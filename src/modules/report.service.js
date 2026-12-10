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
import Expense from './expense.model.js';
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
export const validateReportRange = (from, to) => {
  const fromDate = from instanceof Date ? from : new Date(from);
  const toDate = to instanceof Date ? to : new Date(to);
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
    Stock.find({ businessId: tenantId }).select('fullQty emptyQty damagedQty rejectedQty newQty').session(session ?? null).lean(),
    Payment.find({ businessId: tenantId }).select('amount paidAt createdAt').session(session ?? null).lean(),
    Expense.find({ businessId: tenantId, status: 'posted', expenseDate: { $gte: month.start, $lt: month.end } })
      .select('amountPoisha').session(session ?? null).lean(),
    supplierStreams(tenantId, session),
  ]);

  const receiptItems = receipts.flatMap((r) => r.items);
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
        quantity: sumPoisha(todaySales.flatMap((s) => s.items.filter((i) => i.kind !== 'accessory').map((i) => i.quantity))),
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
      outstandingDuePoisha: sumPoisha(allDueSales.map((s) => s.dueAmount)),
      salesWithDue: allDueSales.filter((s) => s.dueAmount > 0).length,
      customersWithDue: new Set(allDueSales.filter((s) => s.dueAmount > 0 && s.customerId).map((s) => String(s.customerId))).size,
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
    },
    month: {
      monthStart: month.start, monthEnd: month.end,
      // Income = append-only customer Payment rows received this month.
      incomePoisha: sumPoisha(monthIncomePayments.map((p) => p.amount)),
      incomeDefinition: 'Sum of customer Payment.amount (sales payments) with paidAt ?? createdAt in the current Asia/Dhaka month.',
      // Outflow = append-only SupplierPayment rows (type=payment, all sourceTypes, counted once) paid this month.
      outflowPoisha: sumPoisha(monthSupplierPayments.map((p) => p.amountPoisha)),
      outflowDefinition: 'Sum of SupplierPayment.amountPoisha (type=payment, all sourceTypes) with paidAt ?? createdAt in the current Asia/Dhaka month.',
      netPoisha: sumPoisha(monthIncomePayments.map((p) => p.amount)) - sumPoisha(monthSupplierPayments.map((p) => p.amountPoisha)),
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
    return { ...base, ...pageMeta(rows.length, p, l), items: paginate(rows, p, l), totals: {
      count: rows.length,
      totalAmountPoisha: sumPoisha(rows.map((r) => r.totalAmountPoisha)),
      paidPoisha: sumPoisha(rows.map((r) => r.amountPaidPoisha)),
      duePoisha: sumPoisha(rows.map((r) => r.amountDuePoisha)),
    } };
  }

  if (type === 'sales') {
    const filter = { businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: window };
    const rows = await Sale.find(filter).sort({ saleDate: -1 }).session(session ?? null).lean();
    return { ...base, ...pageMeta(rows.length, p, l), items: paginate(rows, p, l), totals: {
      count: rows.length,
      quantity: sumPoisha(rows.flatMap((r) => r.items.map((i) => i.quantity))),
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
    const groups = [...byCustomer.values()].sort((a, b) => b.outstandingDuePoisha - a.outstandingDuePoisha);
    return { ...base, ...pageMeta(groups.length, p, l), items: paginate(groups, p, l), totals: {
      customersWithDue: groups.length,
      outstandingDuePoisha: sumPoisha(rows.map((r) => r.dueAmount)),
    } };
  }

  if (type === 'supplier-due') {
    const streams = await supplierStreams(tenantId, session);
    const ids = new Set([
      ...streams.purchases.map((r) => String(r.supplierId)),
      ...streams.payments.map((r) => String(r.supplierId)),
      ...streams.receipts.map((r) => String(r.supplierId)),
    ]);
    const groups = [...ids].map((id) => {
      const obligations = sumPoisha(streams.purchases.filter((r) => String(r.supplierId) === id).map((r) => r.totalAmountPoisha));
      const purchasePaid = sumPoisha(streams.payments.filter((r) => String(r.supplierId) === id && r.sourceType === 'purchase').map((r) => r.amountPoisha));
      const charges = sumPoisha(streams.receipts.filter((r) => String(r.supplierId) === id).flatMap((r) => r.items.map((i) => i.chargePoisha)))
        + sumPoisha(streams.replacements.filter((r) => String(r.supplierId) === id).map((r) => r.chargePoisha));
      const refillPaid = sumPoisha(streams.payments.filter((r) => String(r.supplierId) === id && (r.sourceType === 'refill_batch' || r.sourceType === 'advance')).map((r) => r.amountPoisha));
      // Purchase due and refill credit stay as separate fields per supplier.
      return { supplierId: id, purchaseDuePoisha: obligations - purchasePaid, refillCreditPoisha: charges - refillPaid, combined: false };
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
    return { ...base, ...pageMeta(rows.length, p, l), items: paginate(rows, p, l), totals: {
      count: rows.length,
      quantityIn: sumPoisha(rows.filter((r) => r.direction === 'in').map((r) => r.quantity)),
      quantityOut: sumPoisha(rows.filter((r) => r.direction === 'out').map((r) => r.quantity)),
    } };
  }

  // current-stock (snapshot; range validated above when supplied, not applied)
  const found = await Stock.find({ businessId: tenantId }).sort({ productId: 1 }).session(session ?? null).lean();
  // Rows created before every bucket was set on insert may be missing
  // a quantity field (e.g. accessory rows without newQty) — report
  // them as 0 so clients never receive undefined quantities.
  const rows = found.map((r) => ({
    ...r,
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
  } };
};
