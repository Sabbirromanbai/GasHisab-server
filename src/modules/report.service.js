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
import { withSoldByName } from './actor-names.js';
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

const pageParams = (page, limit) => {
  const p = Number.isSafeInteger(page) ? Math.max(1, page) : 1;
  const l = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  return { page: p, limit: l };
};
const paginate = (items, page, limit) => items.slice((page - 1) * limit, page * limit);
const pageMeta = (total, page, limit) => ({ page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });
const effectiveDate = (row) => row.paidAt ?? row.createdAt;

/** id(string) -> display name for customers/suppliers, tenant-scoped. */
const nameById = async (Model, tenantId, ids, session) => {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (unique.length === 0) return new Map();
  const rows = await Model.find({ businessId: tenantId, _id: { $in: unique } })
    .select('name phone mobile').session(session ?? null).lean();
  return new Map(rows.map((row) => [String(row._id), row]));
};

/** Cylinder vs accessory quantity over sale/purchase line items. */
const splitQuantities = (rows) => ({
  cylinderQuantity: sumPoisha(rows.flatMap((r) => r.items.filter((i) => i.kind !== 'accessory').map((i) => i.quantity))),
  accessoryQuantity: sumPoisha(rows.flatMap((r) => r.items.filter((i) => i.kind === 'accessory').map((i) => i.quantity))),
});

// ---------- shared read helpers (tenant-scoped, read-only) ----------

const supplierStreams = async (tenantId, session) => {
  const purchases = await Purchase.find({ businessId: tenantId, status: 'posted' })
    .select('totalAmountPoisha supplierId').session(session ?? null).lean();
  const payments = await SupplierPayment.find({ businessId: tenantId, type: 'payment' })
    .select('amountPoisha sourceType supplierId paidAt createdAt').session(session ?? null).lean();
  const receipts = await RefillReceipt.find({ businessId: tenantId })
    .select('items supplierId receivedAt').session(session ?? null).lean();
  const replacements = await RefillReplacementReceipt.find({ businessId: tenantId })
    .select('chargePoisha supplierId').session(session ?? null).lean();

  const purchaseObligationsPoisha = sumPoisha(purchases.map((p) => p.totalAmountPoisha));
  const purchasePaidPoisha = sumPoisha(payments.filter((p) => p.sourceType === 'purchase').map((p) => p.amountPoisha));
  const refillChargesPoisha = sumPoisha(receipts.flatMap((r) => r.items.map((i) => i.chargePoisha)));
  const refillReplacementChargesPoisha = sumPoisha(replacements.map((r) => r.chargePoisha));
  const refillPaidPoisha = sumPoisha(payments.filter((p) => p.sourceType === 'refill_batch' || p.sourceType === 'advance').map((p) => p.amountPoisha));
  return {
    purchases, payments, receipts, replacements,
    purchaseObligationsPoisha, purchasePaidPoisha,
    purchaseDuePoisha: purchaseObligationsPoisha - purchasePaidPoisha,
    refillChargesPoisha, refillReplacementChargesPoisha, refillPaidPoisha,
    refillCreditPoisha: refillChargesPoisha + refillReplacementChargesPoisha - refillPaidPoisha,
  };
};

// ---------- dashboard ----------

export const getDashboard = async ({ businessId, now, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const instant = now === undefined ? new Date() : (now instanceof Date ? now : new Date(now));
  if (Number.isNaN(instant.getTime())) throw new ValidationError('now must be a valid date.', 'INVALID_DATE');
  const day = dhakaDayRange(instant);
  const month = dhakaMonthRange(instant);
  const inRange = (date, range) => date && date >= range.start && date < range.end;

  const [todaySales, allDueSales, receipts, batches, stocks, monthPayments, monthExpenses, streams] = await Promise.all([
    Sale.find({ businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: { $gte: day.start, $lt: day.end } })
      .select('total paidAmount dueAmount items').session(session ?? null).lean(),
    Sale.find({ businessId: tenantId, status: { $ne: 'cancelled' } })
      .select('dueAmount customerId').session(session ?? null).lean(),
    RefillReceipt.find({ businessId: tenantId, receivedAt: { $gte: day.start, $lt: day.end } })
      .select('items').session(session ?? null).lean(),
    RefillBatch.find({ businessId: tenantId, dispatchedAt: { $gte: day.start, $lt: day.end } })
      .select('items').session(session ?? null).lean(),
    Stock.find({ businessId: tenantId }).select('fullQty emptyQty damagedQty rejectedQty newQty accessoryQty').session(session ?? null).lean(),
    Payment.find({ businessId: tenantId }).select('amount paidAt createdAt').session(session ?? null).lean(),
    Expense.find({ businessId: tenantId, status: 'posted', expenseDate: { $gte: month.start, $lt: month.end } })
      .select('amountPoisha').session(session ?? null).lean(),
    supplierStreams(tenantId, session),
  ]);

  const receiptItems = receipts.flatMap((r) => r.items);
  const openingDues = await openingDueByCustomer(tenantId, { session });
  const openingDueRemainingPoisha = sumPoisha([...openingDues.values()].map((o) => o.openingDueRemainingPoisha));
  const todaySplit = splitQuantities(todaySales);
  const monthIncomePayments = monthPayments.filter((p) => inRange(effectiveDate(p), month));
  const monthSupplierPayments = streams.payments.filter((p) => inRange(effectiveDate(p), month));

  return {
    generatedAt: instant,
    timezone: 'Asia/Dhaka',
    today: {
      dayStart: day.start, dayEnd: day.end,
      // New-cylinder sales today (Sale rows only; refill is NOT a sale).
      sales: {
        count: todaySales.length,
        // `quantity` stays the cylinder count (historical); accessories separate.
        quantity: todaySplit.cylinderQuantity,
        cylinderQuantity: todaySplit.cylinderQuantity,
        accessoryQuantity: todaySplit.accessoryQuantity,
        totalPoisha: sumPoisha(todaySales.map((s) => s.total)),
        paidPoisha: sumPoisha(todaySales.map((s) => s.paidAmount)),
        duePoisha: sumPoisha(todaySales.map((s) => s.dueAmount)),
      },
      // Refill activity today, from immutable RefillReceipt / RefillBatch rows.
      refill: {
        receiptCount: receipts.length,
        fullQty: sumPoisha(receiptItems.map((i) => i.fullQty)),
        rejectedQty: sumPoisha(receiptItems.map((i) => i.rejectedQty)),
        damagedQty: sumPoisha(receiptItems.map((i) => i.damagedQty)),
        cylindersReceived: sumPoisha(receiptItems.map((i) => i.fullQty + i.rejectedQty + i.damagedQty)),
        chargePoisha: sumPoisha(receiptItems.map((i) => i.chargePoisha)),
        dispatchedBatchCount: batches.length,
        dispatchedQty: sumPoisha(batches.flatMap((b) => b.items.map((i) => i.dispatchedQty))),
      },
    },
    // Outstanding customer due: sum of Sale.dueAmount, non-cancelled sales.
    customerDue: {
      // Sale due + remaining opening due (আগের বাকি).
      outstandingDuePoisha: sumPoisha(allDueSales.map((s) => s.dueAmount)) + openingDueRemainingPoisha,
      openingDueRemainingPoisha,
      salesWithDue: allDueSales.filter((s) => s.dueAmount > 0).length,
      customersWithDue: new Set([
        ...allDueSales.filter((s) => s.dueAmount > 0 && s.customerId).map((s) => String(s.customerId)),
        ...openingDues.keys(),
      ]).size,
    },
    // Supplier streams kept SEPARATE; never combined into one balance.
    supplierDue: {
      purchaseDuePoisha: streams.purchaseDuePoisha,
      purchaseObligationsPoisha: streams.purchaseObligationsPoisha,
      purchasePaidPoisha: streams.purchasePaidPoisha,
      refillCreditPoisha: streams.refillCreditPoisha,
      refillChargesPoisha: streams.refillChargesPoisha + streams.refillReplacementChargesPoisha,
      refillPaidPoisha: streams.refillPaidPoisha,
      combined: false,
    },
    // Current stock buckets; `newQty` is separate new-cylinder inventory.
    stock: {
      fullQty: sumPoisha(stocks.map((s) => s.fullQty ?? 0)),
      emptyQty: sumPoisha(stocks.map((s) => s.emptyQty ?? 0)),
      damagedQty: sumPoisha(stocks.map((s) => s.damagedQty ?? 0)),
      rejectedQty: sumPoisha(stocks.map((s) => s.rejectedQty ?? 0)),
      newQty: sumPoisha(stocks.map((s) => s.newQty ?? 0)),
      // Accessories are ordinary stock, never cylinders — reported apart.
      accessoryQty: sumPoisha(stocks.map((s) => s.accessoryQty ?? 0)),
      cylinderQty: sumPoisha(stocks.map((s) => (s.fullQty ?? 0) + (s.emptyQty ?? 0) + (s.damagedQty ?? 0) + (s.rejectedQty ?? 0) + (s.newQty ?? 0))),
    },
    month: {
      monthStart: month.start, monthEnd: month.end,
      // Income = append-only customer Payment rows received this month.
      incomePoisha: sumPoisha(monthIncomePayments.map((p) => p.amount)),
      incomeDefinition: 'Sum of customer Payment.amount (sales payments) with paidAt ?? createdAt in the current Asia/Dhaka month.',
      // Outflow = append-only SupplierPayment rows (type=payment, all sourceTypes, counted once) paid this month.
      outflowPoisha: sumPoisha(monthSupplierPayments.map((p) => p.amountPoisha)),
      outflowDefinition: 'Sum of SupplierPayment.amountPoisha (type=payment, all sourceTypes) with paidAt ?? createdAt in the current Asia/Dhaka month.',
      // Month balance = income − supplier outflow − expenses. Expenses used
      // to be reported beside the balance but left out of it.
      netPoisha: sumPoisha(monthIncomePayments.map((p) => p.amount))
        - sumPoisha(monthSupplierPayments.map((p) => p.amountPoisha))
        - sumPoisha(monthExpenses.map((e) => e.amountPoisha)),
      // Step 8 Expense: posted expenses dated inside this Dhaka month; voided excluded.
      expensePoisha: sumPoisha(monthExpenses.map((e) => e.amountPoisha)),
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
    const rows = await Purchase.find(filter).sort({ purchasedAt: -1 }).session(session ?? null).lean();
    const suppliers = await nameById(Supplier, tenantId, rows.map((r) => r.supplierId), session);
    const items = rows.map((r) => ({ ...r, supplierName: suppliers.get(String(r.supplierId))?.name ?? null }));
    return { ...base, ...pageMeta(rows.length, p, l), items: paginate(items, p, l), totals: {
      count: rows.length,
      ...splitQuantities(rows),
      totalAmountPoisha: sumPoisha(rows.map((r) => r.totalAmountPoisha)),
      paidPoisha: sumPoisha(rows.map((r) => r.amountPaidPoisha)),
      duePoisha: sumPoisha(rows.map((r) => r.amountDuePoisha)),
    } };
  }

  if (type === 'sales') {
    const filter = { businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: window };
    const rows = await Sale.find(filter).sort({ saleDate: -1 }).session(session ?? null).lean();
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
    return { ...base, ...pageMeta(rows.length, p, l), items: paginate(items, p, l), totals: {
      count: rows.length,
      quantity: sumPoisha(rows.flatMap((r) => r.items.map((i) => i.quantity))),
      ...splitQuantities(rows),
      totalPoisha: sumPoisha(rows.map((r) => r.total)),
      paidPoisha: sumPoisha(rows.map((r) => r.paidAmount)),
      duePoisha: sumPoisha(rows.map((r) => r.dueAmount)),
    } };
  }

  if (type === 'refills') {
    const filter = { businessId: tenantId, receivedAt: window };
    const rows = await RefillReceipt.find(filter).sort({ receivedAt: -1 }).session(session ?? null).lean();
    const items = rows.flatMap((r) => r.items);
    return { ...base, ...pageMeta(rows.length, p, l), items: paginate(rows, p, l), totals: {
      receiptCount: rows.length,
      fullQty: sumPoisha(items.map((i) => i.fullQty)),
      rejectedQty: sumPoisha(items.map((i) => i.rejectedQty)),
      damagedQty: sumPoisha(items.map((i) => i.damagedQty)),
      cylindersReceived: sumPoisha(items.map((i) => i.fullQty + i.rejectedQty + i.damagedQty)),
      chargePoisha: sumPoisha(items.map((i) => i.chargePoisha)),
    } };
  }

  if (type === 'expenses') {
    // Posted expenses only; voided rows stay in history but never in totals.
    const filter = { businessId: tenantId, status: 'posted', expenseDate: window };
    const rows = await Expense.find(filter).sort({ expenseDate: -1 }).session(session ?? null).lean();
    const byCategory = new Map();
    for (const row of rows) {
      const entry = byCategory.get(row.category) ?? { category: row.category, count: 0, amountPoisha: 0 };
      entry.count += 1; entry.amountPoisha += row.amountPoisha;
      byCategory.set(row.category, entry);
    }
    return { ...base, ...pageMeta(rows.length, p, l), items: paginate(rows, p, l), totals: {
      count: rows.length,
      totalAmountPoisha: sumPoisha(rows.map((r) => r.amountPoisha)),
      byCategory: [...byCategory.values()].sort((a, b) => b.amountPoisha - a.amountPoisha),
    } };
  }

  if (type === 'customer-due') {
    const rows = await Sale.find({ businessId: tenantId, status: { $ne: 'cancelled' }, dueAmount: { $gt: 0 } })
      .select('customerId total paidAmount dueAmount').session(session ?? null).lean();
    const byCustomer = new Map();
    for (const row of rows) {
      const key = row.customerId ? String(row.customerId) : null;
      const entry = byCustomer.get(key) ?? { customerId: row.customerId ?? null, salesCount: 0, totalPoisha: 0, paidPoisha: 0, outstandingDuePoisha: 0 };
      entry.salesCount += 1; entry.totalPoisha += row.total; entry.paidPoisha += row.paidAmount; entry.outstandingDuePoisha += row.dueAmount;
      byCustomer.set(key, entry);
    }
    // Merge remaining opening due (আগের বাকি) into each customer's balance;
    // a customer with only opening due still appears.
    const openingDues = await openingDueByCustomer(tenantId, { session });
    for (const [key, opening] of openingDues) {
      const entry = byCustomer.get(key) ?? { customerId: opening.customer._id, salesCount: 0, totalPoisha: 0, paidPoisha: 0, outstandingDuePoisha: 0 };
      entry.openingDuePoisha = opening.openingDuePoisha;
      entry.openingDuePaidPoisha = opening.openingDuePaidPoisha;
      entry.openingDueRemainingPoisha = opening.openingDueRemainingPoisha;
      entry.outstandingDuePoisha += opening.openingDueRemainingPoisha;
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
    const ids = new Set([
      ...streams.purchases.map((r) => String(r.supplierId)),
      ...streams.payments.map((r) => String(r.supplierId)),
      ...streams.receipts.map((r) => String(r.supplierId)),
    ]);
    const suppliers = await nameById(Supplier, tenantId, [...ids], session);
    const groups = [...ids].map((id) => {
      const obligations = sumPoisha(streams.purchases.filter((r) => String(r.supplierId) === id).map((r) => r.totalAmountPoisha));
      const purchasePaid = sumPoisha(streams.payments.filter((r) => String(r.supplierId) === id && r.sourceType === 'purchase').map((r) => r.amountPoisha));
      const charges = sumPoisha(streams.receipts.filter((r) => String(r.supplierId) === id).flatMap((r) => r.items.map((i) => i.chargePoisha)))
        + sumPoisha(streams.replacements.filter((r) => String(r.supplierId) === id).map((r) => r.chargePoisha));
      const refillPaid = sumPoisha(streams.payments.filter((r) => String(r.supplierId) === id && (r.sourceType === 'refill_batch' || r.sourceType === 'advance')).map((r) => r.amountPoisha));
      // Purchase due and refill credit stay as separate fields per supplier.
      return { supplierId: id, supplierName: suppliers.get(id)?.name ?? null, purchaseDuePoisha: obligations - purchasePaid, refillCreditPoisha: charges - refillPaid, combined: false };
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
    const rows = await StockMovement.find(filter).sort({ createdAt: -1 }).session(session ?? null).lean();
    const productIds = [...new Set(rows.map((r) => String(r.productId)))];
    const products = productIds.length
      ? await Product.find({ businessId: tenantId, _id: { $in: productIds } })
        .select('kind brand cylinderSizeKg nameEn nameBn').session(session ?? null).lean()
      : [];
    const productById = new Map(products.map((prod) => [String(prod._id), prod]));
    const items = rows.map((r) => {
      const product = productById.get(String(r.productId));
      return { ...r, productName: productLabel(product), productKind: product?.kind ?? null };
    });
    const qty = (direction, accessory) => sumPoisha(items
      .filter((r) => r.direction === direction && (r.stockBucket === 'accessory') === accessory)
      .map((r) => r.quantity));
    return { ...base, ...pageMeta(rows.length, p, l), items: paginate(items, p, l), totals: {
      count: rows.length,
      quantityIn: sumPoisha(rows.filter((r) => r.direction === 'in').map((r) => r.quantity)),
      quantityOut: sumPoisha(rows.filter((r) => r.direction === 'out').map((r) => r.quantity)),
      cylinderQuantityIn: qty('in', false),
      cylinderQuantityOut: qty('out', false),
      accessoryQuantityIn: qty('in', true),
      accessoryQuantityOut: qty('out', true),
    } };
  }

  // current-stock (snapshot; range validated above when supplied, not applied)
  const found = await Stock.find({ businessId: tenantId }).sort({ productId: 1 }).session(session ?? null).lean();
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
  return { ...base, ...pageMeta(rows.length, p, l), items: paginate(rows, p, l), totals: {
    fullQty: sumPoisha(rows.map((r) => r.fullQty ?? 0)),
    emptyQty: sumPoisha(rows.map((r) => r.emptyQty ?? 0)),
    damagedQty: sumPoisha(rows.map((r) => r.damagedQty ?? 0)),
    rejectedQty: sumPoisha(rows.map((r) => r.rejectedQty ?? 0)),
    newQty: sumPoisha(rows.map((r) => r.newQty ?? 0)),
    accessoryQty: sumPoisha(rows.map((r) => r.accessoryQty ?? 0)),
    cylinderQty: sumPoisha(rows.map((r) => r.fullQty + r.emptyQty + r.damagedQty + r.rejectedQty + r.newQty)),
  } };
};
