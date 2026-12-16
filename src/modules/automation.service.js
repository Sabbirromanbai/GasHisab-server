/**
 * GasHisab Automation V1.
 *
 * Four rules, all tenant-scoped by `businessId` (same convention as every
 * other module — the id comes from verified tenant context or from the
 * Business row itself in the scheduler, never from request input):
 *
 * 1. Low stock — sellable stock (Stock.fullQty + Stock.newQty, the two
 *    sellable buckets report.service reports separately) below the
 *    threshold (default 10) creates ONE warning per product, with a
 *    24-hour cooldown (dedupeKey "low_stock:<productId>").
 * 2. Due reminder — a customer whose non-cancelled sales still owe money
 *    (sum of Sale.dueAmount, same definition as report.service) and whose
 *    OLDEST due sale is 7+ days old gets a warning; 15+ days = urgent.
 *    The notification carries a wa.me link with a prefilled Bangla text —
 *    the dealer taps it and sends it himself. NOTHING is auto-sent.
 *    Same 24-hour cooldown per customer.
 * 3. Daily report — one notification per business per Asia/Dhaka day
 *    (dedupeKey "daily_report:<yyyy-mm-dd>"): today's sale total, cash
 *    collected, new due, expense total and estimated profit. Sale totals
 *    use the same definitions as report.service (non-cancelled Sale rows
 *    in the Dhaka day) but are aggregated for that day only (Phase 2D —
 *    the scheduler no longer builds a full dashboard per tenant);
 *    estimated profit is the sale margin (unitPrice − product
 *    purchasePrice) minus today's expenses.
 * 4. Monthly report — one notification per business per Asia/Dhaka month
 *    (dedupeKey "monthly_report:<yyyy-mm>"), generated for the PREVIOUS
 *    month by default: that month's sale total, cash collected, new due,
 *    expense total, estimated profit (same margin method as the daily
 *    report) and total quantity sold, plus a comparison against the month
 *    before it (sale / profit % change; null when that month has no data
 *    to divide by). Month totals are computed directly over the Dhaka
 *    month range from report.service `dhakaMonthRange`.
 */
import { randomUUID } from 'node:crypto';
import Business from './business.model.js';
import Customer from './customer.model.js';
import Expense from './expense.model.js';
import Notification from './notification.model.js';
import Product from './product.model.js';
import Sale from './sale.model.js';
import Stock from './stock.model.js';
import { DHAKA_OFFSET_MS, dhakaDayRange, dhakaMonthRange, sumPoisha } from './report.service.js';
import SchedulerLease from './scheduler-lease.model.js';
import { requireObjectId } from '../kernel/index.js';
import { productLabel } from './product-label.js';
import { openingDueByCustomer } from './opening-due.js';

export const LOW_STOCK_THRESHOLD = 10;
export const COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const DUE_WARNING_DAYS = 7;
export const DUE_URGENT_DAYS = 15;

const DAY_MS = 24 * 60 * 60 * 1000;
const requireTenant = (businessId) => requireObjectId(businessId, 'business id');

// Accept either a Business document / plain object or just an id.
const tenantIdOf = (business) => requireTenant(
  business && typeof business === 'object' ? (business._id ?? business.id ?? business) : business,
);

const createNotification = ({ tenantId, type, level, title, body, data, dedupeKey }) => Notification.create({
  businessId: tenantId, type, level, title, body, data, dedupeKey,
});

// ---------- repairing alerts stored before the label fix ----------
// Older alerts were saved with a broken product label baked into the
// text, e.g. title "Low stock: undefinedkg". New alerts use
// productLabel() and are fine, but the stored rows stay broken — and
// the 24h dedupe cooldown stops "Check now" from replacing them. So
// reads repair them: swap the broken token for the product's real
// label (looked up via data.productId) and save the fixed text back,
// so the dealer never sees "undefined" and the row heals for good.
const BROKEN_LABEL = /\b(?:undefined|null)(?:\s+(?:undefined|null))?\s*kg\b|\b(?:undefined|null)\b/gi;

const hasBrokenLabel = (text) => typeof text === 'string' && /\b(?:undefined|null)/i.test(text);

const repairAlertText = (text, label) => (typeof text === 'string'
  ? text.replace(BROKEN_LABEL, label).replace(/\s+/g, ' ').trim()
  : text);

const isBrokenAlert = (note) => hasBrokenLabel(note.title)
  || hasBrokenLabel(note.body)
  || hasBrokenLabel(note.data?.productName);

/** Repair broken stored alerts in place (and persist). Returns the
 *  same array with title/body/data.productName fixed. */
const repairBrokenAlerts = async (tenantId, notes) => {
  const broken = notes.filter(isBrokenAlert);
  if (!broken.length) return notes;
  const productIds = [...new Set(broken.map((n) => n.data?.productId).filter(Boolean))];
  const products = productIds.length
    ? await Product.find({ businessId: tenantId, _id: { $in: productIds } })
      .select('kind brand cylinderSizeKg nameEn nameBn').lean()
    : [];
  const labelByProduct = new Map(products.map((p) => [String(p._id), productLabel(p)]));
  await Promise.all(broken.map(async (note) => {
    const label = labelByProduct.get(String(note.data?.productId)) ?? 'একটি পণ্য';
    note.title = repairAlertText(note.title, label);
    note.body = repairAlertText(note.body, label);
    if (note.data && hasBrokenLabel(note.data.productName)) note.data.productName = label;
    await Notification.updateOne(
      { _id: note._id, businessId: tenantId },
      { $set: { title: note.title, body: note.body, data: note.data } },
    );
  }));
  return notes;
};

// ---------- helpers shared with the route layer ----------

/** Normalize a Bangladeshi phone to international digits for wa.me (880...), or null. */
export const normalizeBdPhone = (raw) => {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('880')) return digits;
  if (digits.startsWith('0')) return `880${digits.slice(1)}`;
  if (digits.length === 10 && digits.startsWith('1')) return `880${digits}`;
  return digits; // already international-looking; use as-is
};

const formatTaka = (poisha) => (poisha % 100 === 0 ? String(poisha / 100) : (poisha / 100).toFixed(2));

/** wa.me link with a prefilled Bangla due-reminder text. No auto-send anywhere. */
export const buildDueWaLink = ({ phone, customerName, duePoisha }) => {
  const normalized = normalizeBdPhone(phone);
  if (!normalized) return null;
  const text = `আসসালামু আলাইকুম ${customerName}, আপনার কাছে আমাদের ${formatTaka(duePoisha)} টাকা বাকি আছে। অনুগ্রহ করে পরিশোধ করবেন। ধন্যবাদ।`;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(text)}`;
};

// ---------- Rule 1: low stock ----------

export const checkLowStock = async (business, { threshold, now = new Date() } = {}) => {
  // Dealer-set threshold (AI/dashboard settings) wins over the default.
  threshold = Number.isInteger(threshold) ? threshold
    : Number.isInteger(business?.settings?.lowStockThreshold) ? business.settings.lowStockThreshold
    : LOW_STOCK_THRESHOLD;
  const tenantId = tenantIdOf(business);
  const stocks = await Stock.find({ businessId: tenantId }).lean();
  // One batched product lookup for the whole tenant (was one query per
  // stock row). Stock rows are bounded by catalog size, not history.
  const products = stocks.length
    ? await Product.find({ businessId: tenantId, _id: { $in: [...new Set(stocks.map((stock) => String(stock.productId)))] } })
      .select('kind brand cylinderSizeKg nameEn nameBn').lean()
    : [];
  const productById = new Map(products.map((product) => [String(product._id), product]));
  let created = 0;
  for (const stock of stocks) {
    // Sellable = refilled full cylinders + brand-new cylinders; accessories
    // keep their on-hand quantity in accessoryQty (they have no full/new
    // buckets, so counting only those would alert on every accessory).
    const fullQty = stock.fullQty ?? 0;
    const newQty = stock.newQty ?? 0;
    const accessoryQty = stock.accessoryQty ?? 0;
    const product = productById.get(String(stock.productId));
    if (!product || product.kind === 'service') continue; // services hold no stock
    const totalQty = product.kind === 'accessory' ? accessoryQty : fullQty + newQty;
    if (totalQty >= threshold) continue;

    const dedupeKey = `low_stock:${stock.productId}`;
    // Accessories have no brand/size — productLabel uses their name, so the
    // alert never reads "undefined undefinedkg".
    const label = productLabel(product);
    const title = `Low stock: ${label}`;
    const body = `${label} এর stock কমে গেছে — মাত্র ${totalQty}টি আছে (সীমা ${threshold})। তাড়াতাড়ি stock আনুন।`;
    const data = {
      productId: String(stock.productId),
      productName: label,
      kind: product.kind ?? 'lpg_cylinder',
      brand: product.brand ?? null,
      cylinderSizeKg: product.cylinderSizeKg ?? null,
      fullQty, newQty, accessoryQty, totalQty, threshold,
    };

    const recent = await Notification.findOne({
      businessId: tenantId, dedupeKey, createdAt: { $gte: new Date(now.getTime() - COOLDOWN_MS) },
    }).lean();
    if (recent) {
      // Cooldown: no new alert. But a stored alert from before the label
      // fix ("Low stock: undefinedkg") gets its text refreshed in place,
      // so "Check now" heals it instead of keeping the broken text.
      if (isBrokenAlert(recent)) {
        await Notification.updateOne(
          { _id: recent._id, businessId: tenantId },
          { $set: { title, body, data } },
        );
      }
      continue;
    }

    await createNotification({
      tenantId, type: 'low_stock', level: 'warning', title, body, data, dedupeKey,
    });
    created += 1;
  }
  return created;
};

// ---------- Rule 2: due reminders ----------

export const checkDueReminders = async (business, { now = new Date() } = {}) => {
  const tenantId = tenantIdOf(business);
  // Outstanding due per customer: sum of Sale.dueAmount over non-cancelled
  // sales (same definition as report.service), aggregated in Mongo so rows
  // returned are bounded by customer count. Age = oldest due sale's
  // effective date (saleDate ?? createdAt); a sale with neither date
  // contributes its due but not an age (the far-future sentinel is ignored
  // by $min whenever a real date exists, and read back as "no date").
  const NO_DATE = new Date(8640000000000000);
  const [saleGroups, openingDues] = await Promise.all([
    Sale.aggregate([
      {
        $match: {
          businessId: tenantId, status: { $ne: 'cancelled' },
          dueAmount: { $gt: 0 }, customerId: { $exists: true, $ne: null },
        },
      },
      {
        $group: {
          _id: '$customerId',
          duePoisha: { $sum: '$dueAmount' },
          oldest: {
            $min: {
              $let: {
                vars: { effective: { $ifNull: ['$saleDate', '$createdAt'] } },
                in: { $ifNull: ['$$effective', NO_DATE] },
              },
            },
          },
          invalid: { $sum: { $cond: [{ $isNumber: '$dueAmount' }, 0, 1] } },
        },
      },
    ]),
    openingDueByCustomer(tenantId),
  ]);

  const byCustomer = new Map();
  // Opening due (আগের বাকি) is due too; its age counts from customer creation.
  for (const [key, opening] of openingDues) {
    byCustomer.set(key, {
      customerId: opening.customer._id,
      duePoisha: opening.openingDueRemainingPoisha,
      oldest: opening.customer.createdAt ?? null,
    });
  }
  for (const group of saleGroups) {
    if (group.invalid || !Number.isSafeInteger(group.duePoisha)) {
      throw new Error('Money values must be safe integers (poisha).');
    }
    const key = String(group._id);
    const entry = byCustomer.get(key) ?? { customerId: group._id, duePoisha: 0, oldest: null };
    entry.duePoisha += group.duePoisha;
    if (!Number.isSafeInteger(entry.duePoisha)) throw new Error('Money total exceeds the safe integer poisha range.');
    const oldest = group.oldest && group.oldest.getTime() < NO_DATE.getTime() ? group.oldest : null;
    if (oldest && (!entry.oldest || oldest < entry.oldest)) entry.oldest = oldest;
    byCustomer.set(key, entry);
  }

  const eligible = [];
  for (const entry of byCustomer.values()) {
    if (entry.duePoisha <= 0 || !entry.oldest) continue;
    const ageDays = Math.floor((now.getTime() - new Date(entry.oldest).getTime()) / DAY_MS);
    if (ageDays < DUE_WARNING_DAYS) continue;
    eligible.push({ ...entry, ageDays, level: ageDays >= DUE_URGENT_DAYS ? 'urgent' : 'warning' });
  }
  if (!eligible.length) return 0;

  // Batched cooldown + customer lookups (was two queries per customer).
  const [recent, customers] = await Promise.all([
    Notification.find({
      businessId: tenantId,
      dedupeKey: { $in: eligible.map((entry) => `due_reminder:${entry.customerId}`) },
      createdAt: { $gte: new Date(now.getTime() - COOLDOWN_MS) },
    }).select('dedupeKey').lean(),
    Customer.find({ businessId: tenantId, _id: { $in: eligible.map((entry) => entry.customerId) } })
      .select('name phone mobile').lean(),
  ]);
  const recentlyNotifiedKeys = new Set(recent.map((note) => note.dedupeKey));
  const customerById = new Map(customers.map((customer) => [String(customer._id), customer]));

  let created = 0;
  for (const entry of eligible) {
    const dedupeKey = `due_reminder:${entry.customerId}`;
    if (recentlyNotifiedKeys.has(dedupeKey)) continue;
    const customer = customerById.get(String(entry.customerId));
    if (!customer) continue;
    const phone = customer.mobile ?? customer.phone ?? null;
    const waLink = buildDueWaLink({ phone, customerName: customer.name, duePoisha: entry.duePoisha });

    await createNotification({
      tenantId,
      type: 'due_reminder',
      level: entry.level,
      title: `Due reminder: ${customer.name}`,
      body: `${customer.name} এর কাছে ${formatTaka(entry.duePoisha)} টাকা বাকি ${entry.ageDays} দিন ধরে। WhatsApp এ reminder পাঠান।`,
      data: {
        customerId: String(entry.customerId),
        customerName: customer.name,
        phone,
        waLink,
        duePoisha: entry.duePoisha,
        ageDays: entry.ageDays,
        oldestDueDate: entry.oldest,
      },
      dedupeKey,
    });
    created += 1;
  }
  return created;
};


/** Aggregated sale totals + margin inputs for one Dhaka range (Phase 2D).
 *  Definitions match report.service: non-cancelled Sale rows whose
 *  saleDate is in [start, end). Items are grouped by product in Mongo, so
 *  rows returned are bounded by distinct products sold; margin is then
 *  finished in Node with the exact old rule — a product whose
 *  purchasePrice is not a safe integer contributes no margin. */
const aggregateSalesRange = async (tenantId, range) => {
  const [facet] = await Sale.aggregate([
    { $match: { businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: { $gte: range.start, $lt: range.end } } },
    {
      $facet: {
        docs: [{
          $group: {
            _id: null, count: { $sum: 1 },
            total: { $sum: '$total' }, paid: { $sum: '$paidAmount' }, due: { $sum: '$dueAmount' },
            invalid: {
              $sum: { $cond: [{ $and: [{ $isNumber: '$total' }, { $isNumber: '$paidAmount' }, { $isNumber: '$dueAmount' }] }, 0, 1] },
            },
          },
        }],
        byProduct: [
          { $unwind: '$items' },
          {
            $group: {
              _id: '$items.productId',
              quantity: { $sum: '$items.quantity' },
              revenuePoisha: { $sum: { $multiply: ['$items.unitPrice', '$items.quantity'] } },
              cylinderQuantity: { $sum: { $cond: [{ $ne: ['$items.kind', 'accessory'] }, '$items.quantity', 0] } },
              accessoryQuantity: { $sum: { $cond: [{ $eq: ['$items.kind', 'accessory'] }, '$items.quantity', 0] } },
              invalid: {
                $sum: { $cond: [{ $and: [{ $isNumber: '$items.quantity' }, { $isNumber: '$items.unitPrice' }] }, 0, 1] },
              },
            },
          },
        ],
      },
    },
  ]);
  const docs = facet?.docs[0] ?? { count: 0, total: 0, paid: 0, due: 0 };
  const byProduct = facet?.byProduct ?? [];
  if (docs.invalid || byProduct.some((row) => row.invalid)) {
    throw new Error('Money values must be safe integers (poisha).');
  }
  const products = byProduct.length
    ? await Product.find({ businessId: tenantId, _id: { $in: byProduct.map((row) => row._id) } })
      .select('purchasePrice').lean()
    : [];
  const costByProduct = new Map(products.map((product) => [String(product._id), product.purchasePrice]));
  let marginPoisha = 0;
  for (const row of byProduct) {
    const cost = costByProduct.get(String(row._id));
    if (Number.isSafeInteger(cost)) {
      // (unitPrice − cost) × quantity per line, summed: identical algebra.
      marginPoisha += row.revenuePoisha - cost * row.quantity;
      if (!Number.isSafeInteger(marginPoisha)) throw new Error('Money total exceeds the safe integer poisha range.');
    }
  }
  const totals = {
    salesCount: docs.count,
    saleTotalPoisha: docs.total,
    cashCollectedPoisha: docs.paid,
    newDuePoisha: docs.due,
    marginPoisha,
    totalQuantitySold: sumPoisha(byProduct.map((row) => row.quantity)),
    cylinderQuantitySold: sumPoisha(byProduct.map((row) => row.cylinderQuantity)),
    accessoryQuantitySold: sumPoisha(byProduct.map((row) => row.accessoryQuantity)),
  };
  for (const value of [totals.saleTotalPoisha, totals.cashCollectedPoisha, totals.newDuePoisha]) {
    if (!Number.isSafeInteger(value)) throw new Error('Money total exceeds the safe integer poisha range.');
  }
  return totals;
};

/** Posted-expense total for one Dhaka range, aggregated in Mongo. */
const aggregateExpenseTotal = async (tenantId, range) => {
  const [row] = await Expense.aggregate([
    { $match: { businessId: tenantId, status: 'posted', expenseDate: { $gte: range.start, $lt: range.end } } },
    {
      $group: {
        _id: null, total: { $sum: '$amountPoisha' },
        invalid: { $sum: { $cond: [{ $isNumber: '$amountPoisha' }, 0, 1] } },
      },
    },
  ]);
  if (row?.invalid || !Number.isSafeInteger(row?.total ?? 0)) {
    throw new Error('Money values must be safe integers (poisha).');
  }
  return row?.total ?? 0;
};

// ---------- Rule 3: daily report ----------

const dhakaDateKey = (instant) => {
  const { start } = dhakaDayRange(instant);
  // Dhaka day start in UTC + 6h = the Dhaka calendar date.
  return new Date(start.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
};

export const generateDailyReport = async (business, date = new Date()) => {
  const tenantId = tenantIdOf(business);
  const instant = date instanceof Date ? date : new Date(date);
  const dateKey = dhakaDateKey(instant);
  const dedupeKey = `daily_report:${dateKey}`;

  // Once per business per day — an exact-key check, not a time window.
  const existing = await Notification.findOne({ businessId: tenantId, dedupeKey }).select('_id').lean();
  if (existing) return 0;

  const day = dhakaDayRange(instant);
  // Bounded day aggregation (same sale definitions as report.service).
  const [sales, expenseTotalPoisha] = await Promise.all([
    aggregateSalesRange(tenantId, day),
    aggregateExpenseTotal(tenantId, day),
  ]);
  const summary = {
    date: dateKey,
    salesCount: sales.salesCount,
    saleTotalPoisha: sales.saleTotalPoisha,
    cashCollectedPoisha: sales.cashCollectedPoisha,
    newDuePoisha: sales.newDuePoisha,
    expenseTotalPoisha,
    estimatedProfitPoisha: sales.marginPoisha - expenseTotalPoisha,
  };
  if (!Number.isSafeInteger(summary.estimatedProfitPoisha)) {
    throw new Error('Money total exceeds the safe integer poisha range.');
  }

  await createNotification({
    tenantId,
    type: 'daily_report',
    level: 'info',
    title: `Daily report: ${dateKey}`,
    body: `আজকের বিক্রি ${formatTaka(summary.saleTotalPoisha)} টাকা, আদায় ${formatTaka(summary.cashCollectedPoisha)} টাকা, নতুন বাকি ${formatTaka(summary.newDuePoisha)} টাকা, খরচ ${formatTaka(expenseTotalPoisha)} টাকা, আনুমানিক লাভ ${formatTaka(summary.estimatedProfitPoisha)} টাকা।`,
    data: summary,
    dedupeKey,
  });
  return 1;
};

// ---------- Rule 4: monthly report ----------

const dhakaMonthKey = (monthStart) => new Date(monthStart.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 7);

/** Aggregate one Dhaka month range for a tenant: sale totals straight off
 *  the Sale rows (non-cancelled, same definitions as report.service),
 *  posted expenses, and the daily report's margin method for profit.
 *  Phase 2D: aggregated in Mongo; no month of rows is fetched into Node. */
const aggregateMonth = async (tenantId, range) => {
  const [sales, expenseTotalPoisha] = await Promise.all([
    aggregateSalesRange(tenantId, range),
    aggregateExpenseTotal(tenantId, range),
  ]);
  const estimatedProfitPoisha = sales.marginPoisha - expenseTotalPoisha;
  if (!Number.isSafeInteger(estimatedProfitPoisha)) {
    throw new Error('Money total exceeds the safe integer poisha range.');
  }
  return {
    salesCount: sales.salesCount,
    saleTotalPoisha: sales.saleTotalPoisha,
    cashCollectedPoisha: sales.cashCollectedPoisha,
    newDuePoisha: sales.newDuePoisha,
    expenseTotalPoisha,
    estimatedProfitPoisha,
    totalQuantitySold: sales.totalQuantitySold,
    // Accessories are not cylinders — keep the counts separate.
    cylinderQuantitySold: sales.cylinderQuantitySold,
    accessoryQuantitySold: sales.accessoryQuantitySold,
  };
};

/** % change from `previous` to `current`, 2 decimals; null when there is
 *  nothing meaningful to divide by (previous is 0). Profit can be negative,
 *  so the base uses its absolute value. */
const pctChange = (current, previous) => {
  if (!Number.isSafeInteger(previous) || previous === 0) return null;
  return Math.round(((current - previous) / Math.abs(previous)) * 10000) / 100;
};

const changeWord = (pct) => (pct > 0 ? 'বেড়েছে' : pct < 0 ? 'কমেছে' : 'একই আছে');

export const generateMonthlyReport = async (business, target) => {
  const tenantId = tenantIdOf(business);
  // Default target = the PREVIOUS Dhaka month: step 1ms before this
  // month's start lands inside it. An explicit target is any instant
  // inside the wanted month (same convention as generateDailyReport).
  const targetInstant = target === undefined || target === null
    ? new Date(dhakaMonthRange(new Date()).start.getTime() - 1)
    : (target instanceof Date ? target : new Date(target));
  const range = dhakaMonthRange(targetInstant);
  const monthKey = dhakaMonthKey(range.start);
  const dedupeKey = `monthly_report:${monthKey}`;

  // Once per business per month — an exact-key check, not a time window.
  const existing = await Notification.findOne({ businessId: tenantId, dedupeKey }).select('_id').lean();
  if (existing) return 0;

  const summary = await aggregateMonth(tenantId, range);

  // Comparison base = the month BEFORE the target month.
  const previousRange = dhakaMonthRange(new Date(range.start.getTime() - 1));
  const previous = await aggregateMonth(tenantId, previousRange);
  const previousMonthKey = dhakaMonthKey(previousRange.start);
  // "No data" in the base month = no sales at all that month; both %
  // changes are then null instead of a misleading divide-by-zero number.
  const comparison = {
    previousMonth: previousMonthKey,
    saleTotalPoisha: previous.saleTotalPoisha,
    estimatedProfitPoisha: previous.estimatedProfitPoisha,
    saleChangePct: previous.salesCount > 0 ? pctChange(summary.saleTotalPoisha, previous.saleTotalPoisha) : null,
    profitChangePct: previous.salesCount > 0 ? pctChange(summary.estimatedProfitPoisha, previous.estimatedProfitPoisha) : null,
  };

  let body = `${monthKey} মাসের বিক্রি ${formatTaka(summary.saleTotalPoisha)} টাকা, আদায় ${formatTaka(summary.cashCollectedPoisha)} টাকা, নতুন বাকি ${formatTaka(summary.newDuePoisha)} টাকা, খরচ ${formatTaka(summary.expenseTotalPoisha)} টাকা, আনুমানিক লাভ ${formatTaka(summary.estimatedProfitPoisha)} টাকা, মোট সিলিন্ডার বিক্রি ${summary.cylinderQuantitySold}টি, আনুষঙ্গিক বিক্রি ${summary.accessoryQuantitySold}টি।`;
  if (comparison.saleChangePct !== null) {
    body += ` আগের মাসের তুলনায় বিক্রি ${Math.abs(comparison.saleChangePct)}% ${changeWord(comparison.saleChangePct)}।`;
  }

  await createNotification({
    tenantId,
    type: 'monthly_report',
    level: 'info',
    title: `Monthly report: ${monthKey}`,
    body,
    data: { month: monthKey, ...summary, comparison },
    dedupeKey,
  });
  return 1;
};

// ---------- run everything ----------

/** Run all rules for ONE business. Returns per-rule created counts. */
export const runAutomationsForBusiness = async (business, { now = new Date(), includeDailyReport = true, includeMonthlyReport = true } = {}) => {
  const lowStock = await checkLowStock(business, { now });
  const dueReminders = await checkDueReminders(business, { now });
  const dailyReport = includeDailyReport ? await generateDailyReport(business, now) : 0;
  // No target passed: the monthly rule defaults to the previous month and
  // its exact dedupe key makes hourly scheduler ticks after the first a no-op.
  const monthlyReport = includeMonthlyReport ? await generateMonthlyReport(business) : 0;
  return {
    lowStock, dueReminders, dailyReport, monthlyReport,
    total: lowStock + dueReminders + dailyReport + monthlyReport,
  };
};

// ---------- scheduler overlap prevention (Phase 2D) ----------
//
// Two layers, both "skip, never queue" — the hourly tick is idempotent
// (24h cooldowns + exact dedupe keys), so a skipped tick loses nothing
// and queueing would only pile up stale work:
// 1. In-process guard: a second runAllAutomations() in this process
//    returns immediately with { skipped: true, reason: 'already_running' }.
// 2. DB lease (SchedulerLease): across instances, one atomic claim wins;
//    the loser returns { skipped: true, reason: 'lease_held' }. The
//    holder renews on a heartbeat and releases in `finally`; if it
//    crashes, the lease expires and the next tick claims it. If renewal
//    finds the lease was taken over, the run stops before the next
//    tenant instead of overlapping the new holder.

export const SCHEDULER_LEASE_KEY = 'automation';
// The tick runs hourly; a 55-minute lease renewed every third of its
// life leaves ample margin while freeing a crashed holder within the hour.
export const SCHEDULER_LEASE_MS = 55 * 60 * 1000;

let automationRunInProcess = false;

/** Atomically claim the lease. Returns the owner token, or null when a
 *  live lease is held by someone else. Exported for tests/ops checks. */
export const acquireSchedulerLease = async ({ leaseKey = SCHEDULER_LEASE_KEY, leaseMs = SCHEDULER_LEASE_MS, owner = randomUUID() } = {}) => {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs);
  // Claim an existing expired (or already ours) lease atomically: exactly
  // one racer's filter still matches after the winner extends expiry.
  const claimed = await SchedulerLease.findOneAndUpdate(
    { _id: leaseKey, $or: [{ expiresAt: { $lte: now } }, { owner }] },
    { $set: { owner, acquiredAt: now, expiresAt } },
    { returnDocument: 'after' },
  ).lean();
  if (claimed) return owner;
  try {
    await SchedulerLease.create({ _id: leaseKey, owner, acquiredAt: now, expiresAt });
    return owner;
  } catch (error) {
    // Duplicate key: another instance created/claimed it first.
    if (error?.code === 11000) return null;
    throw error;
  }
};

/** Release only our own lease; a taken-over lease is left untouched. */
export const releaseSchedulerLease = async ({ leaseKey = SCHEDULER_LEASE_KEY, owner } = {}) => {
  if (!owner) return false;
  const result = await SchedulerLease.deleteOne({ _id: leaseKey, owner });
  return (result.deletedCount ?? 0) > 0;
};

/**
 * Scheduler entry point: every active business, one by one. A failure in
 * one business is logged, collected in `failures`, and never stops the
 * others or the server. Overlapping runs are skipped (see above).
 * `runner`/`leaseKey`/`leaseMs` are internal seams for tests; production
 * callers pass only `now`.
 */
export const runAllAutomations = async ({
  now = new Date(),
  leaseKey = SCHEDULER_LEASE_KEY,
  leaseMs = SCHEDULER_LEASE_MS,
  runner = runAutomationsForBusiness,
} = {}) => {
  const totals = {
    businesses: 0, lowStock: 0, dueReminders: 0, dailyReport: 0, monthlyReport: 0,
    total: 0, skipped: false, reason: null, failures: [],
  };
  if (automationRunInProcess) return { ...totals, skipped: true, reason: 'already_running' };
  automationRunInProcess = true;
  const effectiveLeaseMs = Number.isSafeInteger(leaseMs) && leaseMs >= 1000 ? leaseMs : SCHEDULER_LEASE_MS;
  let owner = null;
  let heartbeat = null;
  let leaseLost = false;
  try {
    owner = await acquireSchedulerLease({ leaseKey, leaseMs: effectiveLeaseMs });
    if (!owner) return { ...totals, skipped: true, reason: 'lease_held' };

    heartbeat = setInterval(async () => {
      try {
        const renewed = await SchedulerLease.updateOne(
          { _id: leaseKey, owner },
          { $set: { expiresAt: new Date(Date.now() + effectiveLeaseMs) } },
        );
        if ((renewed.matchedCount ?? 0) === 0) leaseLost = true;
      } catch {
        // A failed renewal is retried on the next heartbeat; expiry is
        // the backstop, and leaseLost stops us before another tenant.
      }
    }, Math.max(250, Math.floor(effectiveLeaseMs / 3)));
    heartbeat.unref?.();

    const businesses = await Business.find({ status: 'active' }).select('_id').lean();
    totals.businesses = businesses.length;
    for (const business of businesses) {
      if (leaseLost) {
        totals.skipped = true;
        totals.reason = 'lease_lost';
        console.error('Automation run stopped: scheduler lease was taken over.');
        break;
      }
      try {
        const result = await runner(business, { now });
        totals.lowStock += result.lowStock;
        totals.dueReminders += result.dueReminders;
        totals.dailyReport += result.dailyReport;
        totals.monthlyReport += result.monthlyReport;
        totals.total += result.total;
      } catch (error) {
        // Tenant failure isolation: log/collect and continue with the rest.
        totals.failures.push({ businessId: String(business._id), errorName: error?.name ?? 'Error' });
        console.error(`Automation run failed for business ${business._id} (${error?.name ?? 'Error'}).`);
      }
    }
    return totals;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (owner) await releaseSchedulerLease({ leaseKey, owner }).catch(() => {});
    automationRunInProcess = false;
  }
};

// ---------- notification reads (used by the route) ----------

export const listNotifications = async ({ businessId, page = 1, limit = 50 } = {}) => {
  const tenantId = requireTenant(businessId);
  const p = Number.isSafeInteger(page) && page >= 1 ? page : 1;
  const l = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(100, limit) : 50;
  const [total, unreadCount, items] = await Promise.all([
    Notification.countDocuments({ businessId: tenantId }),
    Notification.countDocuments({ businessId: tenantId, isRead: false }),
    Notification.find({ businessId: tenantId }).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
  ]);
  // Heal alerts stored before the label fix ("Low stock: undefinedkg")
  // so the dealer never sees "undefined" — repaired text is saved back.
  await repairBrokenAlerts(tenantId, items);
  return { notifications: items, unreadCount, page: p, limit: l, total, totalPages: Math.max(1, Math.ceil(total / l)) };
};

export const markNotificationRead = async ({ businessId, notificationId } = {}) => {
  const tenantId = requireTenant(businessId);
  const id = requireObjectId(notificationId, 'notification id');
  // Tenant-scoped update: another business's notification is simply not found.
  const updated = await Notification.findOneAndUpdate(
    { _id: id, businessId: tenantId },
    { $set: { isRead: true, readAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  return updated;
};

/** Mark every unread notification of this business read (bell opened /
 * alerts page checked). Returns how many were cleared. Tenant-scoped. */
export const markAllNotificationsRead = async ({ businessId } = {}) => {
  const tenantId = requireTenant(businessId);
  const result = await Notification.updateMany(
    { businessId: tenantId, isRead: false },
    { $set: { isRead: true, readAt: new Date() } },
  );
  return { markedRead: result.modifiedCount ?? 0, unreadCount: 0 };
};
