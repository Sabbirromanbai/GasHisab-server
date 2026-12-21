/**
 * Dashboard & Reports Foundation (Phase 2 Step 9). READ-ONLY ONLY.
 *
 * No mutation, no auto-repair, no inferred financial entries anywhere in this
 * module. Every query is tenant-first: `businessId` comes only from verified
 * auth (route layer) and is re-validated here with `requireObjectId`.
 * All money is integer poisha; sums are checked for safe-integer overflow.
 *
 * Calculation definitions (exact; do not silently change):
 * - todaySales: non-cancelled `Sale` rows with `saleDate` inside today's
 *   Asia/Dhaka day; total/paid/due are the Sale row's own total/paidAmount/
 *   dueAmount (same semantics as customer.service `getCustomerDue`).
 * - todayRefill: `RefillReceipt` rows with `receivedAt` inside today (Dhaka);
 *   cylindersReceived = sum(fullQty + rejectedQty + damagedQty) over receipt
 *   items; chargePoisha = sum(items.chargePoisha) (full-only plant charge,
 *   as stored by refill.service).
 * - customerOutstandingDue: sum of `Sale.dueAmount` over ALL non-cancelled
 *   sales of the business (no date bound).
 * - supplierPurchaseDue: sum(posted `Purchase.totalAmountPoisha`) minus
 *   sum(`SupplierPayment` sourceType='purchase', type='payment') — exactly
 *   the Purchase stream of supplier.service `getSupplierBalanceSummary`.
 * - supplierRefillCredit: sum(receipt items.chargePoisha) + sum(
 *   `RefillReplacementReceipt.chargePoisha`) minus sum(`SupplierPayment`
 *   sourceType in ('refill_batch', 'advance'), type='payment') — the
 *   refill.service `getSupplierAccountSummary` balance, restricted to the
 *   refill stream (batch payments + standalone plant advances) so
 *   Purchase payments are never netted against refill charges.
 *   Purchase and Refill streams are reported SEPARATELY and NEVER merged.
 * - currentStock: sums of `Stock` fullQty/emptyQty/damagedQty/rejectedQty,
 *   with newQty (new-cylinder inventory) summed and reported SEPARATELY.
 * - monthIncome: sum of append-only customer `Payment.amount` whose
 *   effective date (paidAt ?? createdAt) falls in the current Dhaka month.
 *   `Sale.paidAmount` is a cache of these same payments and is NOT added —
 *   counting both would double-count. (Payment only exists for sales in
 *   this codebase; there is no customer refill-payment ledger.)
 * - monthOutflow: sum of append-only `SupplierPayment.amountPoisha`
 *   (type='payment', ALL sourceTypes, each payment counted once) whose
 *   effective date (paidAt ?? createdAt) falls in the current Dhaka month.
 * - monthExpense: sum of `Expense.amountPoisha` over POSTED expenses whose
 *   `expenseDate` falls in the current Dhaka month (Step 8 Expense module).
 *   Voided expenses are excluded, mirroring cancelled-sale exclusion.
 */
import Customer from './customer.model.js';
import Expense from './expense.model.js';
import Product from './product.model.js';
import Supplier from './supplier.model.js';
import { productLabel } from './product-label.js';
import { openingDueByCustomer } from './opening-due.js';
import { withSoldByName, withCreatedByName } from './actor-names.js';
import Payment from './payment.model.js';
import Purchase from './purchase.model.js';
import RefillBatch from './refill-batch.model.js';
import RefillReceipt from './refill-receipt.model.js';
import RefillReplacementReceipt from './refill-replacement-receipt.model.js';
import Sale from './sale.model.js';
import Stock from './stock.model.js';
import StockMovement from './stock-movement.model.js';
import SupplierPayment from './supplier-payment.model.js';
import { ValidationError } from '../errors.js';
import { requireObjectId } from '../kernel/index.js';

const requireTenant = (businessId) => requireObjectId(businessId, 'business id');

// Asia/Dhaka is UTC+06:00 year-round (no DST), so Dhaka wall-clock boundaries
// are a fixed offset from UTC.
export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;
export const REPORT_TYPES = Object.freeze([
  'purchases', 'sales', 'refills', 'expenses', 'customer-due', 'supplier-due', 'stock-movements', 'current-stock',
]);

/** Start/end (UTC Dates, [start, end)) of the Asia/Dhaka calendar day containing `instant`. */
export const dhakaDayRange = (instant = new Date()) => {
  const now = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(now.getTime())) throw new ValidationError('A valid date is required.', 'INVALID_DATE');
  const shifted = new Date(now.getTime() + DHAKA_OFFSET_MS);
  const startMs = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - DHAKA_OFFSET_MS;
  return { start: new Date(startMs), end: new Date(startMs + 24 * 60 * 60 * 1000) };
};

/** Start/end (UTC Dates, [start, end)) of the Asia/Dhaka calendar month containing `instant`. */
export const dhakaMonthRange = (instant = new Date()) => {
  const now = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(now.getTime())) throw new ValidationError('A valid date is required.', 'INVALID_DATE');
  const shifted = new Date(now.getTime() + DHAKA_OFFSET_MS);
  const startMs = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1) - DHAKA_OFFSET_MS;
  const endMs = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 1) - DHAKA_OFFSET_MS;
  return { start: new Date(startMs), end: new Date(endMs) };
};

/**
 * Validate a report date range. Both bounds are inclusive calendar instants;
 * internally converted to [from, toExclusive). Rejects invalid dates,
 * reversed ranges, and ranges longer than 366 days.
 */
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Dhaka midnight (UTC instant) of a YYYY-MM-DD calendar date, or null. */
const dhakaDateOnlyStart = (value) => {
  if (typeof value !== 'string') return null;
  const match = DATE_ONLY.exec(value.trim());
  if (!match) return null;
  const startMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - DHAKA_OFFSET_MS;
  // Reject impossible dates (2026-02-31 rolls over in Date.UTC).
  const check = new Date(startMs + DHAKA_OFFSET_MS);
  if (check.getUTCFullYear() !== Number(match[1]) || check.getUTCMonth() !== Number(match[2]) - 1 || check.getUTCDate() !== Number(match[3])) return null;
  return new Date(startMs);
};

export const validateReportRange = (from, to) => {
  // A date-only bound ("2026-12-10") means that whole Asia/Dhaka calendar
  // day: `from` starts at Dhaka midnight and `to` covers its full day.
  // Without this, from=to=today ended at midnight+1ms and same-day rows
  // (e.g. today's stock movements) never showed up.
  const fromDay = dhakaDateOnlyStart(from);
  const toDay = dhakaDateOnlyStart(to);
  if ((typeof from === 'string' && DATE_ONLY.test(from.trim()) && !fromDay)
    || (typeof to === 'string' && DATE_ONLY.test(to.trim()) && !toDay)) {
    throw new ValidationError('from and to must be valid dates.', 'INVALID_DATE_RANGE');
  }
  const fromDate = fromDay ?? (from instanceof Date ? from : new Date(from));
  const toDate = toDay ? new Date(toDay.getTime() + 24 * 60 * 60 * 1000 - 1)
    : (to instanceof Date ? to : new Date(to));
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    throw new ValidationError('from and to must be valid dates.', 'INVALID_DATE_RANGE');
  }
  if (toDate.getTime() < fromDate.getTime()) {
    throw new ValidationError('to must not be before from.', 'INVALID_DATE_RANGE');
  }
  if (toDate.getTime() - fromDate.getTime() > MAX_RANGE_MS) {
    throw new ValidationError('Date range must not exceed 366 days.', 'DATE_RANGE_TOO_LARGE');
  }
  return { from: fromDate, to: toDate, toExclusive: new Date(toDate.getTime() + 1) };
};

/** Sum integer-poisha values, refusing unsafe totals instead of rounding. */
export const sumPoisha = (values) => {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value)) throw new Error('Money values must be safe integers (poisha).');
    total += value;
    if (!Number.isSafeInteger(total)) throw new Error('Money total exceeds the safe integer poisha range.');
  }
  return total;
};

// Limit cap 200: the frontend pages at 50; totals still span the full
// report window, only the returned `items` page is bounded by the limit.
const pageParams = (page, limit) => {
  const p = Number.isSafeInteger(page) ? Math.max(1, page) : 1;
  const l = Number.isSafeInteger(limit) ? Math.min(200, Math.max(1, limit)) : 50;
  return { page: p, limit: l };
};
const paginate = (items, page, limit) => items.slice((page - 1) * limit, page * limit);
const pageMeta = (total, page, limit) => ({ page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });

/**
 * id(string) -> row for customers/suppliers, tenant-scoped. Callers pass
 * only the ids on the returned page, so the $in lookup stays bounded by
 * the page limit (totals are computed from the full row set separately).
 */
const nameById = async (Model, tenantId, ids, session) => {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (unique.length === 0) return new Map();
  const rows = await Model.find({ businessId: tenantId, _id: { $in: unique } })
    .select('name phone mobile').session(session ?? null).lean();
  return new Map(rows.map((row) => [String(row._id), row]));
};

// ---------- shared read helpers (tenant-scoped, read-only) ----------
//
// Phase 2D: totals are computed with Mongo aggregation / bounded page
// queries instead of fetching the tenant's whole history into Node.
// Result rows are bounded by page size, distinct customers/suppliers, or
// a single totals row. Definitions above are unchanged; every aggregate
// total is re-checked as a safe integer before it leaves this module.

const assertSafeTotal = (value, label = 'Money total') => {
  if (!Number.isSafeInteger(value)) throw new Error(`${label} exceeds the safe integer poisha range.`);
  return value;
};

/** Run an aggregation (joining `session` when given) and return its rows. */
const aggregateRows = (Model, pipeline, session) => {
  const query = Model.aggregate(pipeline);
  if (session) query.session(session);
  return query;
};
const aggregateOne = async (Model, pipeline, session) => (await aggregateRows(Model, pipeline, session))[0] ?? null;

/** $group accumulator counting rows where any listed path is not a number.
 *  The old in-Node sums threw on such corrupt rows; $sum would silently
 *  skip them, so aggregates carry this count and we throw the same way. */
const invalidCount = (...paths) => ({
  $sum: { $cond: [{ $and: paths.map((path) => ({ $isNumber: path })) }, 0, 1] },
});
const checkInvalid = (...rows) => {
  for (const row of rows) {
    if (row?.invalid) throw new Error('Money values must be safe integers (poisha).');
  }
};
/** Like invalidCount, but a missing/null path is allowed (treated as 0). */
const invalidOptionalCount = (...paths) => ({
  $sum: {
    $cond: [{
      $and: paths.map((path) => ({
        $or: [{ $isNumber: path }, { $eq: [{ $type: path }, 'missing'] }, { $eq: [{ $type: path }, 'null'] }],
      })),
    }, 0, 1],
  },
});

/** Match rows whose effective date (paidAt ?? createdAt) is in [start, end).
 *  `paidAt: null` matches a missing OR null paidAt, exactly the `??` rule;
 *  each $or branch can use its own index (paidAt / createdAt). */
const effectiveInRange = (range) => ({
  $or: [
    { paidAt: { $gte: range.start, $lt: range.end } },
    { paidAt: null, createdAt: { $gte: range.start, $lt: range.end } },
  ],
});
/** Same effective-date test as an aggregation expression (for $cond). */
const effectiveInRangeExpr = (range) => ({
  $let: {
    vars: { effective: { $ifNull: ['$paidAt', '$createdAt'] } },
    in: { $and: [{ $gte: ['$$effective', range.start] }, { $lt: ['$$effective', range.end] }] },
  },
});

/** One bounded page + exact total count for a dated report. The `_id`
 *  tiebreaker only makes equal-date ordering deterministic across pages. */
const pageQuery = (Model, filter, sortField, session, page, limit) => Promise.all([
  Model.countDocuments(filter).session(session ?? null),
  Model.find(filter).sort({ [sortField]: -1, _id: -1 }).skip((page - 1) * limit).limit(limit)
    .session(session ?? null).lean(),
]);

/**
 * Supplier purchase/refill streams, aggregated per supplier (rows bounded
 * by supplier count, never by history length). `present` preserves the
 * historical supplier-due group membership exactly: a supplier appears
 * when it has a posted purchase, a type='payment' supplier payment (any
 * sourceType, incl. 'opening_balance'), or a refill receipt. A supplier
 * with ONLY a replacement-receipt charge contributes to the totals but
 * does not get its own group (unchanged behaviour, kept deliberately).
 * When `month` is given, monthOutflowPoisha (type='payment', ALL
 * sourceTypes, effective date in month) is folded into the same pass.
 */
const supplierStreams = async (tenantId, session, month = null) => {
  const [purchaseRows, paymentRows, receiptFacet, replacementRows] = await Promise.all([
    aggregateRows(Purchase, [
      { $match: { businessId: tenantId, status: 'posted' } },
      { $group: { _id: '$supplierId', total: { $sum: '$totalAmountPoisha' }, invalid: invalidCount('$totalAmountPoisha') } },
    ], session),
    aggregateRows(SupplierPayment, [
      { $match: { businessId: tenantId, type: 'payment' } },
      {
        $group: {
          _id: '$supplierId',
          purchasePaid: { $sum: { $cond: [{ $eq: ['$sourceType', 'purchase'] }, '$amountPoisha', 0] } },
          refillPaid: { $sum: { $cond: [{ $in: ['$sourceType', ['refill_batch', 'advance']] }, '$amountPoisha', 0] } },
          monthOutflow: { $sum: month ? { $cond: [effectiveInRangeExpr(month), '$amountPoisha', 0] } : 0 },
          invalid: invalidCount('$amountPoisha'),
        },
      },
    ], session),
    aggregateOne(RefillReceipt, [
      { $match: { businessId: tenantId } },
      {
        $facet: {
          suppliers: [{ $group: { _id: '$supplierId' } }],
          charges: [
            { $unwind: '$items' },
            { $group: { _id: '$supplierId', total: { $sum: '$items.chargePoisha' }, invalid: invalidCount('$items.chargePoisha') } },
          ],
        },
      },
    ], session),
    aggregateRows(RefillReplacementReceipt, [
      { $match: { businessId: tenantId } },
      { $group: { _id: '$supplierId', total: { $sum: '$chargePoisha' }, invalid: invalidCount('$chargePoisha') } },
    ], session),
  ]);
  checkInvalid(...purchaseRows, ...paymentRows, ...(receiptFacet?.charges ?? []), ...replacementRows);

  const bySupplier = new Map();
  const entryFor = (supplierId) => {
    const key = String(supplierId);
    if (!bySupplier.has(key)) {
      bySupplier.set(key, {
        supplierId, present: false, obligationsPoisha: 0, purchasePaidPoisha: 0,
        refillChargesPoisha: 0, refillPaidPoisha: 0,
      });
    }
    return bySupplier.get(key);
  };
  for (const row of purchaseRows) { const e = entryFor(row._id); e.present = true; e.obligationsPoisha = assertSafeTotal(row.total); }
  for (const row of paymentRows) {
    const e = entryFor(row._id); e.present = true;
    e.purchasePaidPoisha = assertSafeTotal(row.purchasePaid);
    e.refillPaidPoisha = assertSafeTotal(row.refillPaid);
  }
  for (const row of receiptFacet?.suppliers ?? []) entryFor(row._id).present = true;
  for (const row of receiptFacet?.charges ?? []) entryFor(row._id).refillChargesPoisha = assertSafeTotal(row.total);
  for (const row of replacementRows) {
    const e = entryFor(row._id);
    e.refillChargesPoisha = assertSafeTotal(e.refillChargesPoisha + assertSafeTotal(row.total));
  }

  const entries = [...bySupplier.values()];
  const purchaseObligationsPoisha = sumPoisha(entries.map((e) => e.obligationsPoisha));
  const purchasePaidPoisha = sumPoisha(entries.map((e) => e.purchasePaidPoisha));
  const refillChargesPoisha = sumPoisha(entries.map((e) => e.refillChargesPoisha));
  const refillPaidPoisha = sumPoisha(entries.map((e) => e.refillPaidPoisha));
  return {
    bySupplier,
    purchaseObligationsPoisha, purchasePaidPoisha,
    purchaseDuePoisha: assertSafeTotal(purchaseObligationsPoisha - purchasePaidPoisha),
    refillChargesPoisha, refillPaidPoisha,
    refillCreditPoisha: assertSafeTotal(refillChargesPoisha - refillPaidPoisha),
    monthOutflowPoisha: sumPoisha(paymentRows.map((row) => assertSafeTotal(row.monthOutflow))),
  };
};

// ---------- dashboard ----------

export const getDashboard = async ({ businessId, now, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const instant = now === undefined ? new Date() : (now instanceof Date ? now : new Date(now));
  if (Number.isNaN(instant.getTime())) throw new ValidationError('now must be a valid date.', 'INVALID_DATE');
  const day = dhakaDayRange(instant);
  const month = dhakaMonthRange(instant);

  const [todayFacet, dueGroups, receiptFacet, batchFacet, stockRow, incomeRow, expenseRow, streams, openingDues] = await Promise.all([
    aggregateOne(Sale, [
      { $match: { businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: { $gte: day.start, $lt: day.end } } },
      {
        $facet: {
          docs: [{
            $group: {
              _id: null, count: { $sum: 1 },
              total: { $sum: '$total' }, paid: { $sum: '$paidAmount' }, due: { $sum: '$dueAmount' },
              invalid: invalidCount('$total', '$paidAmount', '$dueAmount'),
            },
          }],
          items: [
            { $unwind: '$items' },
            {
              $group: {
                _id: null,
                cylinderQuantity: { $sum: { $cond: [{ $ne: ['$items.kind', 'accessory'] }, '$items.quantity', 0] } },
                accessoryQuantity: { $sum: { $cond: [{ $eq: ['$items.kind', 'accessory'] }, '$items.quantity', 0] } },
                invalid: invalidCount('$items.quantity'),
              },
            },
          ],
        },
      },
    ], session),
    // Outstanding due grouped by customer (rows = distinct customers).
    aggregateRows(Sale, [
      { $match: { businessId: tenantId, status: { $ne: 'cancelled' } } },
      {
        $group: {
          _id: '$customerId',
          due: { $sum: '$dueAmount' },
          salesWithDue: { $sum: { $cond: [{ $gt: ['$dueAmount', 0] }, 1, 0] } },
          invalid: invalidCount('$dueAmount'),
        },
      },
    ], session),
    aggregateOne(RefillReceipt, [
      { $match: { businessId: tenantId, receivedAt: { $gte: day.start, $lt: day.end } } },
      {
        $facet: {
          docs: [{ $group: { _id: null, count: { $sum: 1 } } }],
          items: [
            { $unwind: '$items' },
            {
              $group: {
                _id: null,
                fullQty: { $sum: '$items.fullQty' }, rejectedQty: { $sum: '$items.rejectedQty' },
                damagedQty: { $sum: '$items.damagedQty' }, chargePoisha: { $sum: '$items.chargePoisha' },
                invalid: invalidCount('$items.fullQty', '$items.rejectedQty', '$items.damagedQty', '$items.chargePoisha'),
              },
            },
          ],
        },
      },
    ], session),
    aggregateOne(RefillBatch, [
      { $match: { businessId: tenantId, dispatchedAt: { $gte: day.start, $lt: day.end } } },
      {
        $facet: {
          docs: [{ $group: { _id: null, count: { $sum: 1 } } }],
          items: [
            { $unwind: '$items' },
            { $group: { _id: null, dispatchedQty: { $sum: '$items.dispatchedQty' }, invalid: invalidCount('$items.dispatchedQty') } },
          ],
        },
      },
    ], session),
    aggregateOne(Stock, [
      { $match: { businessId: tenantId } },
      {
        $group: {
          _id: null,
          fullQty: { $sum: { $ifNull: ['$fullQty', 0] } },
          emptyQty: { $sum: { $ifNull: ['$emptyQty', 0] } },
          damagedQty: { $sum: { $ifNull: ['$damagedQty', 0] } },
          rejectedQty: { $sum: { $ifNull: ['$rejectedQty', 0] } },
          newQty: { $sum: { $ifNull: ['$newQty', 0] } },
          accessoryQty: { $sum: { $ifNull: ['$accessoryQty', 0] } },
          invalid: invalidOptionalCount('$fullQty', '$emptyQty', '$damagedQty', '$rejectedQty', '$newQty', '$accessoryQty'),
        },
      },
    ], session),
    aggregateOne(Payment, [
      { $match: { businessId: tenantId, ...effectiveInRange(month) } },
      { $group: { _id: null, total: { $sum: '$amount' }, invalid: invalidCount('$amount') } },
    ], session),
    aggregateOne(Expense, [
      { $match: { businessId: tenantId, status: 'posted', expenseDate: { $gte: month.start, $lt: month.end } } },
      { $group: { _id: null, total: { $sum: '$amountPoisha' }, invalid: invalidCount('$amountPoisha') } },
    ], session),
    supplierStreams(tenantId, session, month),
    openingDueByCustomer(tenantId, { session }),
  ]);

  const todayDocs = todayFacet?.docs[0] ?? { count: 0, total: 0, paid: 0, due: 0 };
  const todayItems = todayFacet?.items[0] ?? { cylinderQuantity: 0, accessoryQuantity: 0 };
  const receiptDocs = receiptFacet?.docs[0] ?? { count: 0 };
  const receiptItems = receiptFacet?.items[0] ?? { fullQty: 0, rejectedQty: 0, damagedQty: 0, chargePoisha: 0 };
  const batchDocs = batchFacet?.docs[0] ?? { count: 0 };
  const batchItems = batchFacet?.items[0] ?? { dispatchedQty: 0 };
  const stock = stockRow ?? { fullQty: 0, emptyQty: 0, damagedQty: 0, rejectedQty: 0, newQty: 0, accessoryQty: 0 };
  checkInvalid(todayDocs, todayItems, receiptItems, batchItems, stock, incomeRow, expenseRow, ...dueGroups);

  const openingDueRemainingPoisha = sumPoisha([...openingDues.values()].map((o) => o.openingDueRemainingPoisha));
  const incomePoisha = assertSafeTotal(incomeRow?.total ?? 0);
  const expensePoisha = assertSafeTotal(expenseRow?.total ?? 0);
  const outflowPoisha = streams.monthOutflowPoisha;

  return {
    generatedAt: instant,
    timezone: 'Asia/Dhaka',
    today: {
      dayStart: day.start, dayEnd: day.end,
      // New-cylinder sales today (Sale rows only; refill is NOT a sale).
      sales: {
        count: todayDocs.count,
        // `quantity` stays the cylinder count (historical); accessories separate.
        quantity: assertSafeTotal(todayItems.cylinderQuantity, 'Quantity total'),
        cylinderQuantity: assertSafeTotal(todayItems.cylinderQuantity, 'Quantity total'),
        accessoryQuantity: assertSafeTotal(todayItems.accessoryQuantity, 'Quantity total'),
        totalPoisha: assertSafeTotal(todayDocs.total),
        paidPoisha: assertSafeTotal(todayDocs.paid),
        duePoisha: assertSafeTotal(todayDocs.due),
      },
      // Refill activity today, from immutable RefillReceipt / RefillBatch rows.
      refill: {
        receiptCount: receiptDocs.count,
        fullQty: assertSafeTotal(receiptItems.fullQty, 'Quantity total'),
        rejectedQty: assertSafeTotal(receiptItems.rejectedQty, 'Quantity total'),
        damagedQty: assertSafeTotal(receiptItems.damagedQty, 'Quantity total'),
        cylindersReceived: sumPoisha([receiptItems.fullQty, receiptItems.rejectedQty, receiptItems.damagedQty]),
        chargePoisha: assertSafeTotal(receiptItems.chargePoisha),
        dispatchedBatchCount: batchDocs.count,
        dispatchedQty: assertSafeTotal(batchItems.dispatchedQty, 'Quantity total'),
      },
    },
    // Outstanding customer due: sum of Sale.dueAmount, non-cancelled sales.
    customerDue: {
      // Sale due + remaining opening due (আগের বাকি).
      outstandingDuePoisha: assertSafeTotal(sumPoisha(dueGroups.map((g) => assertSafeTotal(g.due))) + openingDueRemainingPoisha),
      openingDueRemainingPoisha,
      salesWithDue: sumPoisha(dueGroups.map((g) => g.salesWithDue)),
      customersWithDue: new Set([
        ...dueGroups.filter((g) => g.salesWithDue > 0 && g._id).map((g) => String(g._id)),
        ...openingDues.keys(),
      ]).size,
    },
    // Supplier streams kept SEPARATE; never combined into one balance.
    supplierDue: {
      purchaseDuePoisha: streams.purchaseDuePoisha,
      purchaseObligationsPoisha: streams.purchaseObligationsPoisha,
      purchasePaidPoisha: streams.purchasePaidPoisha,
      refillCreditPoisha: streams.refillCreditPoisha,
      refillChargesPoisha: streams.refillChargesPoisha,
      refillPaidPoisha: streams.refillPaidPoisha,
      combined: false,
    },
    // Current stock buckets; `newQty` is separate new-cylinder inventory.
    stock: {
      fullQty: assertSafeTotal(stock.fullQty, 'Quantity total'),
      emptyQty: assertSafeTotal(stock.emptyQty, 'Quantity total'),
      damagedQty: assertSafeTotal(stock.damagedQty, 'Quantity total'),
      rejectedQty: assertSafeTotal(stock.rejectedQty, 'Quantity total'),
      newQty: assertSafeTotal(stock.newQty, 'Quantity total'),
      // Accessories are ordinary stock, never cylinders — reported apart.
      accessoryQty: assertSafeTotal(stock.accessoryQty, 'Quantity total'),
      cylinderQty: sumPoisha([stock.fullQty, stock.emptyQty, stock.damagedQty, stock.rejectedQty, stock.newQty]),
    },
    month: {
      monthStart: month.start, monthEnd: month.end,
      // Income = append-only customer Payment rows received this month.
      incomePoisha,
      incomeDefinition: 'Sum of customer Payment.amount (sales payments) with paidAt ?? createdAt in the current Asia/Dhaka month.',
      // Outflow = append-only SupplierPayment rows (type=payment, all sourceTypes, counted once) paid this month.
      outflowPoisha,
      outflowDefinition: 'Sum of SupplierPayment.amountPoisha (type=payment, all sourceTypes) with paidAt ?? createdAt in the current Asia/Dhaka month.',
      // Month balance = income − supplier outflow − expenses. Expenses used
      // to be reported beside the balance but left out of it.
      netPoisha: assertSafeTotal(incomePoisha - outflowPoisha - expensePoisha),
      // Step 8 Expense: posted expenses dated inside this Dhaka month; voided excluded.
      expensePoisha,
    },
  };
};

// ---------- reports ----------

export const getReport = async ({ businessId, type, from, to, page = 1, limit = 50, session } = {}) => {
  const tenantId = requireTenant(businessId);
  if (!REPORT_TYPES.includes(type)) {
    throw new ValidationError(`type must be one of: ${REPORT_TYPES.join(', ')}.`, 'INVALID_REPORT_TYPE');
  }
  const { page: p, limit: l } = pageParams(page, limit);
  // Snapshot reports (current-stock, customer-due, supplier-due) describe
  // "now", not a window: a supplied range is validated but does not filter.
  const hasRange = from !== undefined && from !== null && to !== undefined && to !== null;
  const range = hasRange ? validateReportRange(from, to) : null;
  const dated = ['purchases', 'sales', 'refills', 'expenses', 'stock-movements'].includes(type);
  if (dated && !range) throw new ValidationError('from and to are required for this report.', 'INVALID_DATE_RANGE');
  const window = range ? { $gte: range.from, $lt: range.toExclusive } : null;
  const base = { type, from: range?.from ?? null, to: range?.to ?? null };

  if (type === 'purchases') {
    const filter = { businessId: tenantId, status: 'posted', purchasedAt: window };
    const [[total, rows], facet] = await Promise.all([
      pageQuery(Purchase, filter, 'purchasedAt', session, p, l),
      aggregateOne(Purchase, [
        { $match: filter },
        {
          $facet: {
            docs: [{
              $group: {
                _id: null, count: { $sum: 1 },
                totalAmountPoisha: { $sum: '$totalAmountPoisha' },
                paidPoisha: { $sum: '$amountPaidPoisha' }, duePoisha: { $sum: '$amountDuePoisha' },
                invalid: invalidCount('$totalAmountPoisha', '$amountPaidPoisha', '$amountDuePoisha'),
              },
            }],
            items: [
              { $unwind: '$items' },
              {
                $group: {
                  _id: null,
                  cylinderQuantity: { $sum: { $cond: [{ $ne: ['$items.kind', 'accessory'] }, '$items.quantity', 0] } },
                  accessoryQuantity: { $sum: { $cond: [{ $eq: ['$items.kind', 'accessory'] }, '$items.quantity', 0] } },
                  invalid: invalidCount('$items.quantity'),
                },
              },
            ],
          },
        },
      ], session),
    ]);
    const docs = facet?.docs[0] ?? { count: 0, totalAmountPoisha: 0, paidPoisha: 0, duePoisha: 0 };
    const itemsAgg = facet?.items[0] ?? { cylinderQuantity: 0, accessoryQuantity: 0 };
    checkInvalid(docs, itemsAgg);
    const suppliers = await nameById(Supplier, tenantId, rows.map((r) => r.supplierId), session);
    const items = rows.map((r) => ({ ...r, supplierName: suppliers.get(String(r.supplierId))?.name ?? null }));
    return { ...base, ...pageMeta(total, p, l), items, totals: {
      count: docs.count,
      cylinderQuantity: assertSafeTotal(itemsAgg.cylinderQuantity, 'Quantity total'),
      accessoryQuantity: assertSafeTotal(itemsAgg.accessoryQuantity, 'Quantity total'),
      totalAmountPoisha: assertSafeTotal(docs.totalAmountPoisha),
      paidPoisha: assertSafeTotal(docs.paidPoisha),
      duePoisha: assertSafeTotal(docs.duePoisha),
    } };
  }

  if (type === 'sales') {
    const filter = { businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: window };
    const [[total, rows], facet] = await Promise.all([
      pageQuery(Sale, filter, 'saleDate', session, p, l),
      aggregateOne(Sale, [
        { $match: filter },
        {
          $facet: {
            docs: [{
              $group: {
                _id: null, count: { $sum: 1 },
                totalPoisha: { $sum: '$total' }, paidPoisha: { $sum: '$paidAmount' }, duePoisha: { $sum: '$dueAmount' },
                invalid: invalidCount('$total', '$paidAmount', '$dueAmount'),
              },
            }],
            items: [
              { $unwind: '$items' },
              {
                $group: {
                  _id: null, quantity: { $sum: '$items.quantity' },
                  cylinderQuantity: { $sum: { $cond: [{ $ne: ['$items.kind', 'accessory'] }, '$items.quantity', 0] } },
                  accessoryQuantity: { $sum: { $cond: [{ $eq: ['$items.kind', 'accessory'] }, '$items.quantity', 0] } },
                  invalid: invalidCount('$items.quantity'),
                },
              },
            ],
          },
        },
      ], session),
    ]);
    const docs = facet?.docs[0] ?? { count: 0, totalPoisha: 0, paidPoisha: 0, duePoisha: 0 };
    const itemsAgg = facet?.items[0] ?? { quantity: 0, cylinderQuantity: 0, accessoryQuantity: 0 };
    checkInvalid(docs, itemsAgg);
    // Rows carry only customerId; dealers read names, so resolve them here
    // (walk-in sales without a customer keep customerName: null).
    const customers = await nameById(Customer, tenantId, rows.map((r) => r.customerId), session);
    const namedRows = await withSoldByName(rows, session);
    const items = namedRows.map((r) => {
      const customer = r.customerId ? customers.get(String(r.customerId)) : null;
      return {
        ...r,
        customerName: customer?.name ?? null,
        customerPhone: customer ? (customer.mobile ?? customer.phone ?? null) : null,
      };
    });
    return { ...base, ...pageMeta(total, p, l), items, totals: {
      count: docs.count,
      quantity: assertSafeTotal(itemsAgg.quantity, 'Quantity total'),
      cylinderQuantity: assertSafeTotal(itemsAgg.cylinderQuantity, 'Quantity total'),
      accessoryQuantity: assertSafeTotal(itemsAgg.accessoryQuantity, 'Quantity total'),
      totalPoisha: assertSafeTotal(docs.totalPoisha),
      paidPoisha: assertSafeTotal(docs.paidPoisha),
      duePoisha: assertSafeTotal(docs.duePoisha),
    } };
  }

  if (type === 'refills') {
    const filter = { businessId: tenantId, receivedAt: window };
    const [[total, rows], facet] = await Promise.all([
      pageQuery(RefillReceipt, filter, 'receivedAt', session, p, l),
      aggregateOne(RefillReceipt, [
        { $match: filter },
        {
          $facet: {
            docs: [{ $group: { _id: null, count: { $sum: 1 } } }],
            items: [
              { $unwind: '$items' },
              {
                $group: {
                  _id: null,
                  fullQty: { $sum: '$items.fullQty' }, rejectedQty: { $sum: '$items.rejectedQty' },
                  damagedQty: { $sum: '$items.damagedQty' }, chargePoisha: { $sum: '$items.chargePoisha' },
                  invalid: invalidCount('$items.fullQty', '$items.rejectedQty', '$items.damagedQty', '$items.chargePoisha'),
                },
              },
            ],
          },
        },
      ], session),
    ]);
    const docs = facet?.docs[0] ?? { count: 0 };
    const itemsAgg = facet?.items[0] ?? { fullQty: 0, rejectedQty: 0, damagedQty: 0, chargePoisha: 0 };
    checkInvalid(itemsAgg);
    return { ...base, ...pageMeta(total, p, l), items: rows, totals: {
      receiptCount: docs.count,
      fullQty: assertSafeTotal(itemsAgg.fullQty, 'Quantity total'),
      rejectedQty: assertSafeTotal(itemsAgg.rejectedQty, 'Quantity total'),
      damagedQty: assertSafeTotal(itemsAgg.damagedQty, 'Quantity total'),
      cylindersReceived: sumPoisha([itemsAgg.fullQty, itemsAgg.rejectedQty, itemsAgg.damagedQty]),
      chargePoisha: assertSafeTotal(itemsAgg.chargePoisha),
    } };
  }

  if (type === 'expenses') {
    // Posted expenses only; voided rows stay in history but never in totals.
    const filter = { businessId: tenantId, status: 'posted', expenseDate: window };
    const [[total, rows], facet] = await Promise.all([
      pageQuery(Expense, filter, 'expenseDate', session, p, l),
      aggregateOne(Expense, [
        { $match: filter },
        {
          $facet: {
            docs: [{
              $group: {
                _id: null, count: { $sum: 1 },
                totalAmountPoisha: { $sum: '$amountPoisha' }, invalid: invalidCount('$amountPoisha'),
              },
            }],
            // Category ties break by name so the order is deterministic
            // (the old in-Node sort kept first-seen order on ties).
            byCategory: [
              {
                $group: {
                  _id: '$category', count: { $sum: 1 },
                  amountPoisha: { $sum: '$amountPoisha' }, invalid: invalidCount('$amountPoisha'),
                },
              },
              { $sort: { amountPoisha: -1, _id: 1 } },
            ],
          },
        },
      ], session),
    ]);
    const docs = facet?.docs[0] ?? { count: 0, totalAmountPoisha: 0 };
    const categoryRows = facet?.byCategory ?? [];
    checkInvalid(docs, ...categoryRows);
    return { ...base, ...pageMeta(total, p, l), items: rows, totals: {
      count: docs.count,
      totalAmountPoisha: assertSafeTotal(docs.totalAmountPoisha),
      byCategory: categoryRows.map((row) => ({
        category: row._id, count: row.count, amountPoisha: assertSafeTotal(row.amountPoisha),
      })),
    } };
  }

  if (type === 'customer-due') {
    // Grouped by customer in Mongo (rows = distinct customers with due).
    const [dueRows, openingDues] = await Promise.all([
      aggregateRows(Sale, [
        { $match: { businessId: tenantId, status: { $ne: 'cancelled' }, dueAmount: { $gt: 0 } } },
        {
          $group: {
            _id: '$customerId', salesCount: { $sum: 1 },
            totalPoisha: { $sum: '$total' }, paidPoisha: { $sum: '$paidAmount' },
            outstandingDuePoisha: { $sum: '$dueAmount' },
            invalid: invalidCount('$total', '$paidAmount', '$dueAmount'),
          },
        },
      ], session),
      openingDueByCustomer(tenantId, { session }),
    ]);
    checkInvalid(...dueRows);
    const byCustomer = new Map();
    for (const row of dueRows) {
      byCustomer.set(row._id ? String(row._id) : null, {
        customerId: row._id ?? null, salesCount: row.salesCount,
        totalPoisha: assertSafeTotal(row.totalPoisha), paidPoisha: assertSafeTotal(row.paidPoisha),
        outstandingDuePoisha: assertSafeTotal(row.outstandingDuePoisha),
      });
    }
    // Merge remaining opening due (আগের বাকি) into each customer's balance;
    // a customer with only opening due still appears.
    for (const [key, opening] of openingDues) {
      const entry = byCustomer.get(key) ?? { customerId: opening.customer._id, salesCount: 0, totalPoisha: 0, paidPoisha: 0, outstandingDuePoisha: 0 };
      entry.openingDuePoisha = opening.openingDuePoisha;
      entry.openingDuePaidPoisha = opening.openingDuePaidPoisha;
      entry.openingDueRemainingPoisha = opening.openingDueRemainingPoisha;
      entry.outstandingDuePoisha = assertSafeTotal(entry.outstandingDuePoisha + opening.openingDueRemainingPoisha);
      byCustomer.set(key, entry);
    }
    const customers = await nameById(Customer, tenantId, [...byCustomer.keys()], session);
    const groups = [...byCustomer.entries()].map(([key, entry]) => ({
      openingDuePoisha: 0, openingDuePaidPoisha: 0, openingDueRemainingPoisha: 0, ...entry,
      customerName: key ? (customers.get(key)?.name ?? null) : null,
      customerPhone: key ? (customers.get(key)?.mobile ?? customers.get(key)?.phone ?? null) : null,
    })).sort((a, b) => b.outstandingDuePoisha - a.outstandingDuePoisha);
    return { ...base, ...pageMeta(groups.length, p, l), items: paginate(groups, p, l), totals: {
      customersWithDue: groups.length,
      outstandingDuePoisha: sumPoisha(groups.map((g) => g.outstandingDuePoisha)),
      openingDueRemainingPoisha: sumPoisha(groups.map((g) => g.openingDueRemainingPoisha)),
    } };
  }

  if (type === 'supplier-due') {
    const streams = await supplierStreams(tenantId, session);
    const present = [...streams.bySupplier.values()].filter((e) => e.present);
    const suppliers = await nameById(Supplier, tenantId, present.map((e) => e.supplierId), session);
    const groups = present.map((e) => {
      const id = String(e.supplierId);
      // Purchase due and refill credit stay as separate fields per supplier.
      return {
        supplierId: id, supplierName: suppliers.get(id)?.name ?? null,
        purchaseDuePoisha: assertSafeTotal(e.obligationsPoisha - e.purchasePaidPoisha),
        refillCreditPoisha: assertSafeTotal(e.refillChargesPoisha - e.refillPaidPoisha),
        combined: false,
      };
    }).sort((a, b) => (b.purchaseDuePoisha + b.refillCreditPoisha) - (a.purchaseDuePoisha + a.refillCreditPoisha));
    return { ...base, ...pageMeta(groups.length, p, l), items: paginate(groups, p, l), totals: {
      suppliersWithBalance: groups.length,
      purchaseDuePoisha: streams.purchaseDuePoisha,
      refillCreditPoisha: streams.refillCreditPoisha,
      combined: false,
    } };
  }

  if (type === 'stock-movements') {
    const filter = { businessId: tenantId, createdAt: window };
    const [[total, rows], totalsRow] = await Promise.all([
      pageQuery(StockMovement, filter, 'createdAt', session, p, l),
      aggregateOne(StockMovement, [
        { $match: filter },
        {
          $group: {
            _id: null, count: { $sum: 1 },
            quantityIn: { $sum: { $cond: [{ $eq: ['$direction', 'in'] }, '$quantity', 0] } },
            quantityOut: { $sum: { $cond: [{ $eq: ['$direction', 'out'] }, '$quantity', 0] } },
            cylinderQuantityIn: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'in'] }, { $ne: ['$stockBucket', 'accessory'] }] }, '$quantity', 0] } },
            cylinderQuantityOut: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'out'] }, { $ne: ['$stockBucket', 'accessory'] }] }, '$quantity', 0] } },
            accessoryQuantityIn: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'in'] }, { $eq: ['$stockBucket', 'accessory'] }] }, '$quantity', 0] } },
            accessoryQuantityOut: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'out'] }, { $eq: ['$stockBucket', 'accessory'] }] }, '$quantity', 0] } },
            invalid: invalidCount('$quantity'),
          },
        },
      ], session),
    ]);
    const totals = totalsRow ?? {
      count: 0, quantityIn: 0, quantityOut: 0, cylinderQuantityIn: 0,
      cylinderQuantityOut: 0, accessoryQuantityIn: 0, accessoryQuantityOut: 0,
    };
    checkInvalid(totals);
    const productIds = [...new Set(rows.map((r) => String(r.productId)))];
    const products = productIds.length
      ? await Product.find({ businessId: tenantId, _id: { $in: productIds } })
        .select('kind brand cylinderSizeKg nameEn nameBn').session(session ?? null).lean()
      : [];
    const productById = new Map(products.map((prod) => [String(prod._id), prod]));
    const withBalance = await Promise.all(rows.map(async (r) => {
      const [prior] = await StockMovement.aggregate([
        { $match: { businessId: tenantId, productId: r.productId, stockBucket: r.stockBucket,
          $or: [{ createdAt: { $lt: r.createdAt } }, { createdAt: r.createdAt, _id: { $lt: r._id } }] } },
        { $group: { _id: null, net: { $sum: { $cond: [{ $eq: ['$direction', 'in'] }, '$quantity', { $multiply: [-1, '$quantity'] }] } } } },
      ]).session(session ?? null);
      const balanceBefore = prior?.net ?? 0;
      const delta = r.direction === 'in' ? r.quantity : -r.quantity;
      return { ...r, balanceBefore, balanceAfter: balanceBefore + delta };
    }));
    const named = await withCreatedByName(withBalance, session);
    const items = named.map((r) => {
      const product = productById.get(String(r.productId));
      return { ...r, productName: productLabel(product), productKind: product?.kind ?? null,
        brand: product?.brand ?? null, cylinderSizeKg: product?.cylinderSizeKg ?? null };
    });
    return { ...base, ...pageMeta(total, p, l), items, totals: {
      count: totals.count,
      quantityIn: assertSafeTotal(totals.quantityIn, 'Quantity total'),
      quantityOut: assertSafeTotal(totals.quantityOut, 'Quantity total'),
      cylinderQuantityIn: assertSafeTotal(totals.cylinderQuantityIn, 'Quantity total'),
      cylinderQuantityOut: assertSafeTotal(totals.cylinderQuantityOut, 'Quantity total'),
      accessoryQuantityIn: assertSafeTotal(totals.accessoryQuantityIn, 'Quantity total'),
      accessoryQuantityOut: assertSafeTotal(totals.accessoryQuantityOut, 'Quantity total'),
    } };
  }

  // current-stock (snapshot; range validated above when supplied, not applied)
  const [[total, found], totalsRow] = await Promise.all([
    Promise.all([
      Stock.countDocuments({ businessId: tenantId }).session(session ?? null),
      Stock.find({ businessId: tenantId }).sort({ productId: 1, _id: 1 }).skip((p - 1) * l).limit(l)
        .session(session ?? null).lean(),
    ]),
    aggregateOne(Stock, [
      { $match: { businessId: tenantId } },
      {
        $group: {
          _id: null,
          fullQty: { $sum: { $ifNull: ['$fullQty', 0] } },
          emptyQty: { $sum: { $ifNull: ['$emptyQty', 0] } },
          damagedQty: { $sum: { $ifNull: ['$damagedQty', 0] } },
          rejectedQty: { $sum: { $ifNull: ['$rejectedQty', 0] } },
          newQty: { $sum: { $ifNull: ['$newQty', 0] } },
          accessoryQty: { $sum: { $ifNull: ['$accessoryQty', 0] } },
          invalid: invalidOptionalCount('$fullQty', '$emptyQty', '$damagedQty', '$rejectedQty', '$newQty', '$accessoryQty'),
        },
      },
    ], session),
  ]);
  const stockTotals = totalsRow ?? { fullQty: 0, emptyQty: 0, damagedQty: 0, rejectedQty: 0, newQty: 0, accessoryQty: 0 };
  checkInvalid(stockTotals);
  // Rows created before every bucket was set on insert may be missing
  // a quantity field (e.g. accessory rows without newQty) — report
  // them as 0 so clients never receive undefined quantities.
  const stockProducts = found.length
    ? await Product.find({ businessId: tenantId, _id: { $in: [...new Set(found.map((r) => String(r.productId)))] } })
      .select('kind brand cylinderSizeKg nameEn nameBn').session(session ?? null).lean()
    : [];
  const stockProductById = new Map(stockProducts.map((prod) => [String(prod._id), prod]));
  const rows = found.map((r) => ({
    ...r,
    productName: productLabel(stockProductById.get(String(r.productId))),
    productKind: stockProductById.get(String(r.productId))?.kind ?? null,
    fullQty: r.fullQty ?? 0,
    emptyQty: r.emptyQty ?? 0,
    damagedQty: r.damagedQty ?? 0,
    rejectedQty: r.rejectedQty ?? 0,
    newQty: r.newQty ?? 0,
    accessoryQty: r.accessoryQty ?? 0,
  }));
  return { ...base, ...pageMeta(total, p, l), items: rows, totals: {
    fullQty: assertSafeTotal(stockTotals.fullQty, 'Quantity total'),
    emptyQty: assertSafeTotal(stockTotals.emptyQty, 'Quantity total'),
    damagedQty: assertSafeTotal(stockTotals.damagedQty, 'Quantity total'),
    rejectedQty: assertSafeTotal(stockTotals.rejectedQty, 'Quantity total'),
    newQty: assertSafeTotal(stockTotals.newQty, 'Quantity total'),
    accessoryQty: assertSafeTotal(stockTotals.accessoryQty, 'Quantity total'),
    cylinderQty: sumPoisha([stockTotals.fullQty, stockTotals.emptyQty, stockTotals.damagedQty, stockTotals.rejectedQty, stockTotals.newQty]),
  } };
};

// ---------- monthly complete hisab (পুরো মাসের হিসাব) ----------

/**
 * One Dhaka calendar month, complete: cylinder counts (total / full
 * refill / new / empty returned), brand-wise sales, daily table,
 * due collection (Payment ledger), expenses and estimated profit
 * (margin vs current product purchasePrice, same definition as
 * automation.service, minus posted expenses). Sales counted by
 * saleDate, collections by paidAt ?? createdAt, expenses by
 * expenseDate. Cancelled sales / voided expenses excluded.
 */
export const parseMonthParam = (month) => {
  let year; let monthIndex;
  if (month === undefined || month === null || month === '') {
    const shifted = new Date(Date.now() + DHAKA_OFFSET_MS);
    year = shifted.getUTCFullYear(); monthIndex = shifted.getUTCMonth();
  } else {
    const match = typeof month === 'string' ? /^(\d{4})-(\d{2})$/.exec(month.trim()) : null;
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) {
      throw new ValidationError('Month YYYY-MM আকারে দিন।', 'INVALID_MONTH');
    }
    year = Number(match[1]); monthIndex = Number(match[2]) - 1;
  }
  const start = new Date(Date.UTC(year, monthIndex, 1) - DHAKA_OFFSET_MS);
  const end = new Date(Date.UTC(year, monthIndex + 1, 1) - DHAKA_OFFSET_MS);
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  return { year, monthIndex, start, end, daysInMonth, key: `${year}-${String(monthIndex + 1).padStart(2, '0')}` };
};

const dhakaDayOf = (instant) => new Date(new Date(instant).getTime() + DHAKA_OFFSET_MS).getUTCDate();

export const summariseMonthlySales = (sales, costByProduct = new Map()) => {
  const brands = new Map();
  const totals = {
    salesCount: 0, salesAmountPoisha: 0, paidOnSalesPoisha: 0, newDuePoisha: 0,
    cylinderQty: 0, fullRefillQty: 0, newCylinderQty: 0, emptyReturnedQty: 0,
    accessoryQty: 0, marginPoisha: 0,
  };
  for (const sale of sales) {
    totals.salesCount += 1;
    totals.salesAmountPoisha += sale.total ?? 0;
    totals.paidOnSalesPoisha += sale.paidAmount ?? 0;
    totals.newDuePoisha += sale.dueAmount ?? 0;
    for (const item of sale.items ?? []) {
      const qty = item.quantity ?? 0;
      const line = item.lineTotal ?? qty * (item.unitPrice ?? 0);
      const cost = costByProduct.get(String(item.productId));
      if (Number.isSafeInteger(cost)) totals.marginPoisha += line - cost * qty;
      if (item.kind === 'accessory') { totals.accessoryQty += qty; continue; }
      totals.cylinderQty += qty;
      if (item.source === 'refill') totals.fullRefillQty += qty; else totals.newCylinderQty += qty;
      totals.emptyReturnedQty += item.returnedEmptyQty ?? 0;
      const brand = (item.brand ?? '').trim() || 'অন্যান্য';
      const entry = brands.get(brand) ?? { brand, cylinderQty: 0, fullRefillQty: 0, newCylinderQty: 0, emptyReturnedQty: 0, amountPoisha: 0, sizes: new Map() };
      entry.cylinderQty += qty;
      if (item.source === 'refill') entry.fullRefillQty += qty; else entry.newCylinderQty += qty;
      entry.emptyReturnedQty += item.returnedEmptyQty ?? 0;
      entry.amountPoisha += line;
      const sizeKey = String(item.cylinderSizeKg ?? '');
      const size = entry.sizes.get(sizeKey) ?? { sizeKg: item.cylinderSizeKg ?? null, cylinderQty: 0, amountPoisha: 0 };
      size.cylinderQty += qty; size.amountPoisha += line;
      entry.sizes.set(sizeKey, size);
      brands.set(brand, entry);
    }
  }
  const brandRows = [...brands.values()]
    .map((b) => ({ ...b, sizes: [...b.sizes.values()].sort((a, z) => (a.sizeKg ?? 0) - (z.sizeKg ?? 0)) }))
    .sort((a, z) => z.cylinderQty - a.cylinderQty || z.amountPoisha - a.amountPoisha);
  return { totals, brands: brandRows };
};

export const getMonthlyReport = async ({ businessId, month, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const m = parseMonthParam(month);
  const window = { $gte: m.start, $lt: m.end };
  const [sales, payments, expenses] = await Promise.all([
    Sale.find({ businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: window })
      .select('total paidAmount dueAmount saleDate items').session(session ?? null).lean(),
    Payment.find({ businessId: tenantId, ...effectiveInRange(m) })
      .select('amount paidAt createdAt').session(session ?? null).lean(),
    Expense.find({ businessId: tenantId, status: 'posted', expenseDate: window })
      .select('amountPoisha expenseDate').session(session ?? null).lean(),
  ]);
  const productIds = [...new Set(sales.flatMap((s) => (s.items ?? []).map((i) => String(i.productId))))];
  const products = productIds.length
    ? await Product.find({ businessId: tenantId, _id: { $in: productIds } }).select('purchasePrice').session(session ?? null).lean()
    : [];
  const costByProduct = new Map(products.map((p) => [String(p._id), p.purchasePrice]));
  const { totals, brands } = summariseMonthlySales(sales, costByProduct);

  const days = Array.from({ length: m.daysInMonth }, (_, i) => ({
    date: `${m.key}-${String(i + 1).padStart(2, '0')}`, day: i + 1,
    salesCount: 0, cylinderQty: 0, emptyReturnedQty: 0,
    salesAmountPoisha: 0, collectedPoisha: 0, expensePoisha: 0,
  }));
  for (const sale of sales) {
    const d = days[dhakaDayOf(sale.saleDate) - 1]; if (!d) continue;
    d.salesCount += 1; d.salesAmountPoisha += sale.total ?? 0;
    for (const item of sale.items ?? []) {
      if (item.kind === 'accessory') continue;
      d.cylinderQty += item.quantity ?? 0;
      d.emptyReturnedQty += item.returnedEmptyQty ?? 0;
    }
  }
  let collectedPoisha = 0;
  for (const p of payments) {
    collectedPoisha += p.amount ?? 0;
    const d = days[dhakaDayOf(p.paidAt ?? p.createdAt) - 1];
    if (d) d.collectedPoisha += p.amount ?? 0;
  }
  let expensePoisha = 0;
  for (const e of expenses) {
    expensePoisha += e.amountPoisha ?? 0;
    const d = days[dhakaDayOf(e.expenseDate) - 1];
    if (d) d.expensePoisha += e.amountPoisha ?? 0;
  }
  const estimatedProfitPoisha = totals.marginPoisha - expensePoisha;
  for (const v of [totals.salesAmountPoisha, collectedPoisha, expensePoisha, estimatedProfitPoisha]) assertSafeTotal(v);
  return {
    month: m.key, days, brands,
    totals: { ...totals, collectedPoisha, expensePoisha, estimatedProfitPoisha },
  };
};
