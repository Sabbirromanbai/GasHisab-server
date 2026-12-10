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
 *    reuse report.service `getDashboard`; estimated profit is the sale
 *    margin (unitPrice − product purchasePrice) minus today's expenses.
 * 4. Monthly report — one notification per business per Asia/Dhaka month
 *    (dedupeKey "monthly_report:<yyyy-mm>"), generated for the PREVIOUS
 *    month by default: that month's sale total, cash collected, new due,
 *    expense total, estimated profit (same margin method as the daily
 *    report) and total quantity sold, plus a comparison against the month
 *    before it (sale / profit % change; null when that month has no data
 *    to divide by). Month totals are computed directly over the Dhaka
 *    month range from report.service `dhakaMonthRange`.
 */
import Business from './business.model.js';
import Customer from './customer.model.js';
import Expense from './expense.model.js';
import Notification from './notification.model.js';
import Product from './product.model.js';
import Sale from './sale.model.js';
import Stock from './stock.model.js';
import { DHAKA_OFFSET_MS, dhakaDayRange, dhakaMonthRange, getDashboard, sumPoisha } from './report.service.js';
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

/** True when a notification with this dedupe key was created inside the cooldown window. */
const recentlyNotified = async (tenantId, dedupeKey, now, windowMs = COOLDOWN_MS) => {
  const since = new Date(now.getTime() - windowMs);
  const existing = await Notification.findOne({
    businessId: tenantId, dedupeKey, createdAt: { $gte: since },
  }).select('_id').lean();
  return Boolean(existing);
};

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

export const checkLowStock = async (business, { threshold = LOW_STOCK_THRESHOLD, now = new Date() } = {}) => {
  const tenantId = tenantIdOf(business);
  const stocks = await Stock.find({ businessId: tenantId }).lean();
  let created = 0;
  for (const stock of stocks) {
    // Sellable = refilled full cylinders + brand-new cylinders; accessories
    // keep their on-hand quantity in accessoryQty (they have no full/new
    // buckets, so counting only those would alert on every accessory).
    const fullQty = stock.fullQty ?? 0;
    const newQty = stock.newQty ?? 0;
    const accessoryQty = stock.accessoryQty ?? 0;
    const product = await Product.findOne({ _id: stock.productId, businessId: tenantId })
      .select('kind brand cylinderSizeKg nameEn nameBn').lean();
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
  // sales (same definition as report.service). Age = oldest due sale's date.
  const sales = await Sale.find({
    businessId: tenantId, status: { $ne: 'cancelled' }, dueAmount: { $gt: 0 }, customerId: { $exists: true, $ne: null },
  }).select('customerId dueAmount saleDate createdAt').lean();

  const byCustomer = new Map();
  // Opening due (আগের বাকি) is due too; its age counts from customer creation.
  const openingDues = await openingDueByCustomer(tenantId);
  for (const [key, opening] of openingDues) {
    byCustomer.set(key, {
      customerId: opening.customer._id,
      duePoisha: opening.openingDueRemainingPoisha,
      oldest: opening.customer.createdAt ?? null,
    });
  }
  for (const sale of sales) {
    const key = String(sale.customerId);
    const entry = byCustomer.get(key) ?? { customerId: sale.customerId, duePoisha: 0, oldest: null };
    entry.duePoisha += sale.dueAmount;
    const when = sale.saleDate ?? sale.createdAt;
    if (when && (!entry.oldest || when < entry.oldest)) entry.oldest = when;
    byCustomer.set(key, entry);
  }

  let created = 0;
  for (const entry of byCustomer.values()) {
    if (entry.duePoisha <= 0 || !entry.oldest) continue;
    const ageDays = Math.floor((now.getTime() - new Date(entry.oldest).getTime()) / DAY_MS);
    if (ageDays < DUE_WARNING_DAYS) continue;
    const level = ageDays >= DUE_URGENT_DAYS ? 'urgent' : 'warning';

    const dedupeKey = `due_reminder:${entry.customerId}`;
    if (await recentlyNotified(tenantId, dedupeKey, now)) continue;

    const customer = await Customer.findOne({ _id: entry.customerId, businessId: tenantId })
      .select('name phone mobile').lean();
    if (!customer) continue;
    const phone = customer.mobile ?? customer.phone ?? null;
    const waLink = buildDueWaLink({ phone, customerName: customer.name, duePoisha: entry.duePoisha });

    await createNotification({
      tenantId,
      type: 'due_reminder',
      level,
      title: `Due reminder: ${customer.name}`,
      body: `${customer.name} এর কাছে ${formatTaka(entry.duePoisha)} টাকা বাকি ${ageDays} দিন ধরে। WhatsApp এ reminder পাঠান।`,
      data: {
        customerId: String(entry.customerId),
        customerName: customer.name,
        phone,
        waLink,
        duePoisha: entry.duePoisha,
        ageDays,
        oldestDueDate: entry.oldest,
      },
      dedupeKey,
    });
    created += 1;
  }
  return created;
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
  // Reuse report.service for today's sale totals (non-cancelled, Dhaka day).
  const dashboard = await getDashboard({ businessId: tenantId, now: instant });
  const todaySales = await Sale.find({
    businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: { $gte: day.start, $lt: day.end },
  }).select('items').lean();
  const todayExpenses = await Expense.find({
    businessId: tenantId, status: 'posted', expenseDate: { $gte: day.start, $lt: day.end },
  }).select('amountPoisha').lean();

  // Estimated profit: sale margin per line (price − purchase cost) − expenses.
  const productIds = [...new Set(todaySales.flatMap((s) => s.items.map((i) => String(i.productId))))];
  const products = productIds.length
    ? await Product.find({ businessId: tenantId, _id: { $in: productIds } }).select('purchasePrice').lean()
    : [];
  const costByProduct = new Map(products.map((p) => [String(p._id), p.purchasePrice]));
  let marginPoisha = 0;
  for (const sale of todaySales) {
    for (const item of sale.items) {
      const cost = costByProduct.get(String(item.productId));
      if (Number.isSafeInteger(cost)) marginPoisha += (item.unitPrice - cost) * item.quantity;
    }
  }
  const expenseTotalPoisha = sumPoisha(todayExpenses.map((e) => e.amountPoisha));
  const summary = {
    date: dateKey,
    salesCount: dashboard.today.sales.count,
    saleTotalPoisha: dashboard.today.sales.totalPoisha,
    cashCollectedPoisha: dashboard.today.sales.paidPoisha,
    newDuePoisha: dashboard.today.sales.duePoisha,
    expenseTotalPoisha,
    estimatedProfitPoisha: marginPoisha - expenseTotalPoisha,
  };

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
 *  posted expenses, and the daily report's margin method for profit. */
const aggregateMonth = async (tenantId, range) => {
  const [sales, expenses] = await Promise.all([
    Sale.find({
      businessId: tenantId, status: { $ne: 'cancelled' }, saleDate: { $gte: range.start, $lt: range.end },
    }).select('total paidAmount dueAmount items').lean(),
    Expense.find({
      businessId: tenantId, status: 'posted', expenseDate: { $gte: range.start, $lt: range.end },
    }).select('amountPoisha').lean(),
  ]);

  const productIds = [...new Set(sales.flatMap((s) => s.items.map((i) => String(i.productId))))];
  const products = productIds.length
    ? await Product.find({ businessId: tenantId, _id: { $in: productIds } }).select('purchasePrice').lean()
    : [];
  const costByProduct = new Map(products.map((p) => [String(p._id), p.purchasePrice]));
  let marginPoisha = 0;
  for (const sale of sales) {
    for (const item of sale.items) {
      const cost = costByProduct.get(String(item.productId));
      if (Number.isSafeInteger(cost)) marginPoisha += (item.unitPrice - cost) * item.quantity;
    }
  }
  const expenseTotalPoisha = sumPoisha(expenses.map((e) => e.amountPoisha));
  return {
    salesCount: sales.length,
    saleTotalPoisha: sumPoisha(sales.map((s) => s.total)),
    cashCollectedPoisha: sumPoisha(sales.map((s) => s.paidAmount)),
    newDuePoisha: sumPoisha(sales.map((s) => s.dueAmount)),
    expenseTotalPoisha,
    estimatedProfitPoisha: marginPoisha - expenseTotalPoisha,
    totalQuantitySold: sumPoisha(sales.flatMap((s) => s.items.map((i) => i.quantity))),
    // Accessories are not cylinders — keep the counts separate.
    cylinderQuantitySold: sumPoisha(sales.flatMap((s) => s.items.filter((i) => i.kind !== 'accessory').map((i) => i.quantity))),
    accessoryQuantitySold: sumPoisha(sales.flatMap((s) => s.items.filter((i) => i.kind === 'accessory').map((i) => i.quantity))),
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

/** Scheduler entry point: every active business, one by one. A failure in
 *  one business is logged and never stops the others or the server. */
export const runAllAutomations = async ({ now = new Date() } = {}) => {
  const businesses = await Business.find({ status: 'active' }).select('_id').lean();
  const totals = { businesses: businesses.length, lowStock: 0, dueReminders: 0, dailyReport: 0, monthlyReport: 0, total: 0 };
  for (const business of businesses) {
    try {
      const result = await runAutomationsForBusiness(business, { now });
      totals.lowStock += result.lowStock;
      totals.dueReminders += result.dueReminders;
      totals.dailyReport += result.dailyReport;
      totals.monthlyReport += result.monthlyReport;
      totals.total += result.total;
    } catch {
      console.error('Automation run failed for one business.');
    }
  }
  return totals;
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
