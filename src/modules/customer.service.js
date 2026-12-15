/**
 * Customer Management Foundation (Phase 2 Step 6).
 *
 * Core customer CRUD + read-only history + read-only outstanding due. NOT a
 * financial/payment abstraction; `Sale`/`Payment` unchanged; nothing financial
 * is fabricated or mutated. `businessId` from verified auth; immutable; tenant
 * safe; cross-business not-found. Owner/admin writes (route); member reads.
 * NO destructive delete; `deactivateCustomer` sets `status:'inactive'`. NOT
 * Customer advance/returns/refunds; NOT multi-warehouse. No auto-repair.
 */
import mongoose from 'mongoose';
import Business from './business.model.js';
import BusinessMember from './business-member.model.js';
import Customer from './customer.model.js';
import Payment from './payment.model.js';
import Sale from './sale.model.js';
import User from './user.model.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { inTransaction, normalizeIdempotencyKey, parseBatchIds } from '../kernel/index.js';
import { openingDueByCustomer } from './opening-due.js';
import { withReceivedByName, withSoldByName } from './actor-names.js';
import { requireObjectId } from '../kernel/index.js';

const MAX = 1000;
const requireTenant = (businessId) => requireObjectId(businessId, 'business id');

const requireActor = async (actorId, businessId) => {
  const id = requireObjectId(actorId, 'actor id');
  const actor = await User.exists({ _id: id, status: 'active' });
  const membership = await BusinessMember.exists({ businessId, userId: id, status: 'active' });
  if (!actor || !membership) throw new NotFoundError('An active business member was not found.', 'ACTOR_NOT_FOUND');
  return id;
};
const requireActiveBusiness = async (businessId) => {
  const business = await Business.exists({ _id: businessId, status: 'active' });
  if (!business) throw new NotFoundError('Active business was not found.', 'BUSINESS_NOT_FOUND');
};

const optionalString = (value, field, max) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string.`, 'INVALID_STRING');
  const t = value.trim();
  if (t.length > max) throw new ValidationError(`${field} must be at most ${max} characters.`, 'STRING_TOO_LONG');
  return t === '' ? undefined : t;
};
/**
 * Validate an optional customer GPS location. `undefined` = leave as-is
 * (update) / none (create); `null` = clear it. Accepts captured
 * coordinates, a pasted Maps link, or both; anything else is rejected
 * so a junk value can never become the dealer's delivery pin.
 */
const validateLocation = (location) => {
  if (location === undefined) return undefined;
  if (location === null) return null;
  if (typeof location !== 'object' || Array.isArray(location)) {
    throw new ValidationError('location must be an object with lat/lng and/or mapsUrl.', 'INVALID_LOCATION');
  }
  const out = {};
  const hasLat = location.lat !== undefined && location.lat !== null;
  const hasLng = location.lng !== undefined && location.lng !== null;
  if (hasLat !== hasLng) throw new ValidationError('location needs both lat and lng.', 'INVALID_LOCATION');
  if (hasLat) {
    if (!Number.isFinite(location.lat) || location.lat < -90 || location.lat > 90) {
      throw new ValidationError('location.lat must be between -90 and 90.', 'INVALID_LOCATION');
    }
    if (!Number.isFinite(location.lng) || location.lng < -180 || location.lng > 180) {
      throw new ValidationError('location.lng must be between -180 and 180.', 'INVALID_LOCATION');
    }
    out.lat = location.lat;
    out.lng = location.lng;
  }
  if (location.mapsUrl !== undefined && location.mapsUrl !== null && location.mapsUrl !== '') {
    const url = optionalString(location.mapsUrl, 'location.mapsUrl', 500);
    let parsed;
    try { parsed = new URL(url); } catch { throw new ValidationError('location.mapsUrl must be a valid link.', 'INVALID_LOCATION'); }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ValidationError('location.mapsUrl must be an http(s) link.', 'INVALID_LOCATION');
    }
    out.mapsUrl = url;
  }
  return Object.keys(out).length > 0 ? out : null;
};

const requireName = (name) => {
  if (typeof name !== 'string' || name.trim() === '') throw new ValidationError('name is required.', 'INVALID_NAME');
  if (name.trim().length > 120) throw new ValidationError('name must be at most 120 characters.', 'STRING_TOO_LONG');
  return name.trim();
};

// Mobile/phone normalization for duplicate detection. Blank/undefined -> null (NO duplicate assumption). Not stored destructively.
const normalizeMobile = (value) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ValidationError('mobile must be a string.', 'INVALID_STRING');
  const trimmed = value.trim();
  if (trimmed === '') return null; // blank mobile is NOT treated as a duplicate
  if (trimmed.length > 32) throw new ValidationError('mobile must be at most 32 characters.', 'STRING_TOO_LONG');
  return trimmed;
};

// effective mobile for duplicate checks: `mobile` alias OR `phone`. 
const effectiveMobile = (customer) => normalizeMobile(customer.mobile ?? customer.phone ?? null);

/** Duplicate mobile within same business (active+inactive). Blank -> never duplicate. */
const assertNoDuplicateMobile = async (businessId, mobile, { excludeId } = {}) => {
  const normalized = normalizeMobile(mobile);
  if (!normalized) return; // no unsafe assumption for blank
  const query = { businessId, $or: [{ mobile: normalized }, { phone: normalized }] };
  if (excludeId) query._id = { $ne: requireObjectId(excludeId, 'customer id') };
  const existing = await Customer.findOne(query).select('_id').lean();
  if (existing) throw new ValidationError('A customer with this mobile already exists in this business.', 'DUPLICATE_MOBILE');
};

// ---------- CRUD ----------

export const createCustomer = async ({ businessId, actorId, name, mobile, phone, address, notes, location, status = 'active', openingDuePoisha, openingDue } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId);
  await requireActor(actorId, tenantId);
  const cleanName = requireName(name);
  const mobileValue = mobile !== undefined ? normalizeMobile(mobile) : normalizeMobile(phone ?? null);
  const phoneValue = phone !== undefined ? normalizeMobile(phone) : (mobile !== undefined ? mobileValue : undefined);
  if (status !== 'active' && status !== 'inactive') throw new ValidationError('status must be active or inactive.', 'INVALID_STATUS');
  // Opening due (আগের বাকি), integer poisha; `openingDue` is an accepted alias.
  const openingDueValue = openingDuePoisha ?? openingDue ?? 0;
  if (!Number.isSafeInteger(openingDueValue) || openingDueValue < 0) {
    throw new ValidationError('আগের বাকির টাকা ০ বা তার বেশি পুরো টাকার অঙ্ক হতে হবে।', 'INVALID_OPENING_DUE');
  }
  await assertNoDuplicateMobile(tenantId, mobileValue ?? phoneValue);

  const [customer] = await Customer.create([{
    businessId: tenantId, name: cleanName,
    mobile: mobileValue ?? undefined, phone: phoneValue ?? mobileValue ?? undefined,
    address: optionalString(address, 'address', 500), notes: optionalString(notes, 'notes', MAX),
    location: validateLocation(location) ?? undefined, status,
    openingDuePoisha: openingDueValue,
  }]);
  return customer;
};

export const listCustomers = async ({ businessId, status, search, page = 1, limit = 50, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const filter = { businessId: tenantId };
  if (status === 'active' || status === 'inactive') filter.status = status;
  if (typeof search === 'string' && search.trim()) {
    const re = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: re }, { phone: re }, { mobile: re }];
  }
  const { page: p, limit: l } = pageParams(page, limit);
  const [found, total] = await Promise.all([
    Customer.find(filter).sort({ name: 1 }).skip((p - 1) * l).limit(l).session(session ?? null).lean(),
    Customer.countDocuments(filter).session(session ?? null),
  ]);
  // Outstanding due per listed customer: sale due + remaining opening due.
  // One $group aggregation over just this page's ids (bounded by the page
  // limit), never a per-customer query.
  const ids = found.map((c) => c._id);
  const dueAgg = ids.length
    ? Sale.aggregate([
      { $match: { businessId: tenantId, customerId: { $in: ids }, status: { $ne: 'cancelled' }, dueAmount: { $gt: 0 } } },
      { $group: { _id: '$customerId', duePoisha: { $sum: '$dueAmount' } } },
    ])
    : null;
  if (dueAgg && session) dueAgg.session(session);
  const [dueRows, openingDues] = await Promise.all([
    dueAgg ?? [],
    openingDueByCustomer(tenantId, { customerIds: ids, session }),
  ]);
  const saleDueByCustomer = new Map(dueRows.map((row) => [String(row._id), row.duePoisha]));
  const items = found.map((c) => {
    const opening = openingDues.get(String(c._id));
    const openingDueRemainingPoisha = opening?.openingDueRemainingPoisha ?? 0;
    return {
      ...c,
      openingDuePoisha: c.openingDuePoisha ?? 0,
      openingDueRemainingPoisha,
      outstandingDuePoisha: (saleDueByCustomer.get(String(c._id)) ?? 0) + openingDueRemainingPoisha,
    };
  });
  return { customers: items, page: p, limit: l, total, totalPages: Math.max(1, Math.ceil(total / l)) };
};

export const getCustomer = async (customerId, businessId, { session } = {}) => {
  if (!mongoose.isValidObjectId(customerId)) throw new NotFoundError('Customer not found.', 'CUSTOMER_NOT_FOUND');
  const tenantId = requireTenant(businessId);
  const customer = await Customer.findOne({ _id: customerId, businessId: tenantId }).session(session ?? null).lean();
  if (!customer) throw new NotFoundError('Customer not found.', 'CUSTOMER_NOT_FOUND'); // cross-business => not-found
  return customer;
};

export const updateCustomer = async ({ businessId, actorId, customerId, name, mobile, phone, address, notes, location, status } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId);
  await requireActor(actorId, tenantId);
  const id = requireObjectId(customerId, 'customer id');

  // Optimistic-concurrency retry: `recordOpeningDuePayment` bumps the
  // customer document's `__v` inside its transaction to serialize
  // payments, and a concurrent customer edit does the same via save().
  // Either landing between this load and save() makes Mongoose throw
  // VersionError, which used to leak as a raw 500. Reload and re-apply
  // ONLY the requested fields against the fresh document (concurrent
  // edits to other fields, and the opening-due ledger — which lives in
  // Payment rows, never on this document — are preserved untouched);
  // the duplicate-mobile check re-runs against fresh state each
  // attempt. Exhaustion is a clean, retryable 409, never a 500.
  const VERSION_RETRY_DELAYS_MS = [10, 25, 50];
  for (let attempt = 0; ; attempt += 1) {
    const existing = await Customer.findOne({ _id: id, businessId: tenantId });
    if (!existing) throw new NotFoundError('Customer not found.', 'CUSTOMER_NOT_FOUND');

    const nextMobile = mobile !== undefined ? normalizeMobile(mobile)
      : (phone !== undefined ? normalizeMobile(phone) : effectiveMobile(existing));
    await assertNoDuplicateMobile(tenantId, nextMobile, { excludeId: id });

    if (name !== undefined) existing.name = requireName(name);
    if (mobile !== undefined) existing.mobile = normalizeMobile(mobile) ?? undefined;
    if (phone !== undefined) existing.phone = normalizeMobile(phone) ?? undefined;
    if (address !== undefined) existing.address = optionalString(address, 'address', 500);
    if (notes !== undefined) existing.notes = optionalString(notes, 'notes', MAX);
    if (location !== undefined) existing.location = validateLocation(location) ?? undefined;
    if (status !== undefined) { if (status !== 'active' && status !== 'inactive') throw new ValidationError('status must be active or inactive.', 'INVALID_STATUS'); existing.status = status; }
    try {
      await existing.save();
      return existing;
    } catch (error) {
      if (error?.name !== 'VersionError') throw error;
      if (attempt >= VERSION_RETRY_DELAYS_MS.length) {
        throw new ConflictError(
          'This customer was updated at the same time. Please try again.',
          'CUSTOMER_UPDATE_CONFLICT',
        );
      }
      await new Promise((resolve) => { setTimeout(resolve, VERSION_RETRY_DELAYS_MS[attempt]); });
    }
  }
};

/** Deactivate (no destructive delete). */
export const deactivateCustomer = async ({ businessId, actorId, customerId } = {}) =>
  updateCustomer({ businessId, actorId, customerId, status: 'inactive' });

// ---------- read-only history + due ----------

// Limit cap 200: the frontend pages at 50, and 200 keeps one response
// bounded while still allowing a full batch-due lookup per page.
const pageParams = (page, limit) => {
  const p = Number.isSafeInteger(page) ? Math.max(1, page) : 1;
  const l = Number.isSafeInteger(limit) ? Math.min(200, Math.max(1, limit)) : 50;
  return { page: p, limit: l };
};

/** Customer sale/purchase history (actual `Sale` records; scoped; paginated). */
export const getCustomerSales = async ({ businessId, customerId, page = 1, limit = 50, session } = {}) => {
  const customer = await getCustomer(customerId, businessId, { session });
  const { page: p, limit: l } = pageParams(page, limit);
  const filter = { businessId: requireTenant(businessId), customerId: customer._id };
  const [items, total] = await Promise.all([
    Sale.find(filter).sort({ saleDate: -1 }).skip((p - 1) * l).limit(l).session(session ?? null).lean(),
    Sale.countDocuments(filter).session(session ?? null),
  ]);
  // Rows carry the customer's name/phone (already loaded above — no extra
  // query) so clients never need a separate id→name map for sale rows.
  const named = (await withSoldByName(items, session)).map((sale) => ({
    ...sale,
    customerName: customer.name ?? null,
    customerPhone: customer.mobile ?? customer.phone ?? null,
  }));
  return { sales: named, page: p, limit: l, total, totalPages: Math.max(1, Math.ceil(total / l)) };
};

/** Customer payment history (append-only `Payment`; scoped; paginated; read-only). */
export const getCustomerPayments = async ({ businessId, customerId, page = 1, limit = 50, session } = {}) => {
  const customer = await getCustomer(customerId, businessId, { session });
  const { page: p, limit: l } = pageParams(page, limit);
  const filter = { businessId: requireTenant(businessId), customerId: customer._id };
  const [items, total] = await Promise.all([
    Payment.find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).session(session ?? null).lean(),
    Payment.countDocuments(filter).session(session ?? null),
  ]);
  return { payments: await withReceivedByName(items, session), page: p, limit: l, total, totalPages: Math.max(1, Math.ceil(total / l)) };
};

/** Read-only customer outstanding due derived from `Sale.dueAmount`. Never fabricates or mutates. */
export const getCustomerDue = async ({ businessId, customerId, session } = {}) => {
  const customer = await getCustomer(customerId, businessId, { session });
  const filter = { businessId: requireTenant(businessId), customerId: customer._id };
  const sales = await Sale.find(filter).select('total paidAmount dueAmount status').session(session ?? null).lean();
  let totalSoldPoisha = 0; let totalPaidPoisha = 0; let outstandingDuePoisha = 0; let salesWithDue = 0;
  for (const sale of sales) {
    totalSoldPoisha += sale.total;
    totalPaidPoisha += sale.paidAmount;
    outstandingDuePoisha += sale.dueAmount;
    if (sale.dueAmount > 0) salesWithDue += 1;
  }
  const opening = (await openingDueByCustomer(requireTenant(businessId), { customerIds: [customer._id], session })).get(String(customer._id));
  const openingDuePoisha = customer.openingDuePoisha ?? 0;
  const openingDueRemainingPoisha = opening?.openingDueRemainingPoisha ?? 0;
  return {
    customerId: customer._id, salesCount: sales.length, salesWithDue,
    totalSoldPoisha, totalPaidPoisha,
    openingDuePoisha,
    openingDuePaidPoisha: openingDuePoisha - openingDueRemainingPoisha,
    openingDueRemainingPoisha,
    // Total due = sale due + remaining আগের বাকি.
    outstandingDuePoisha: outstandingDuePoisha + openingDueRemainingPoisha,
  };
};

/**
 * Batch form of `getCustomerDue` for a page of customers
 * (`GET /api/customers/due/batch?ids=id1,id2,…`, max 200 ids).
 *
 * Returns `{ dues: [...] }` where every entry has EXACTLY the fields and
 * calculation of the single-customer due — including that sale totals span
 * ALL of the customer's sales (no cancelled exclusion, same as
 * `getCustomerDue`) and opening-due remaining is clamped at 0 with
 * `openingDuePaidPoisha = openingDuePoisha − remaining` (same derivation as
 * opening-due.js). Entries follow input order; duplicates collapse.
 *
 * Tenant isolation: ids that do not belong to this business (or do not
 * exist) are OMITTED from `dues`, never zero-filled and never an error, so
 * a foreign id reveals nothing. Malformed ids / >200 ids are a 400
 * (`INVALID_IDS` / `TOO_MANY_IDS`, see kernel `parseBatchIds`).
 *
 * Query count is bounded regardless of id count: 1 customer lookup +
 * 1 Sale $group aggregation + 1 opening-due Payment $group aggregation
 * (the last two run in parallel), vs up to 4 queries PER customer when
 * calling `getCustomerDue` in a loop.
 */
export const getCustomerDueBatch = async ({ businessId, ids, customerIds, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const requested = parseBatchIds(ids ?? customerIds);
  const customers = await Customer.find({ _id: { $in: requested }, businessId: tenantId })
    .select('openingDuePoisha').session(session ?? null).lean();
  if (customers.length === 0) return { dues: [] };
  const ownedIds = customers.map((c) => c._id);

  const saleAgg = Sale.aggregate([
    { $match: { businessId: tenantId, customerId: { $in: ownedIds } } },
    {
      $group: {
        _id: '$customerId',
        salesCount: { $sum: 1 },
        salesWithDue: { $sum: { $cond: [{ $gt: ['$dueAmount', 0] }, 1, 0] } },
        totalSoldPoisha: { $sum: '$total' },
        totalPaidPoisha: { $sum: '$paidAmount' },
        saleDuePoisha: { $sum: '$dueAmount' },
      },
    },
  ]);
  const openingAgg = Payment.aggregate([
    { $match: { businessId: tenantId, sourceType: 'opening_due', customerId: { $in: ownedIds } } },
    { $group: { _id: '$customerId', paidPoisha: { $sum: '$amount' } } },
  ]);
  if (session) { saleAgg.session(session); openingAgg.session(session); }
  const [saleRows, openingRows] = await Promise.all([saleAgg, openingAgg]);
  const saleByCustomer = new Map(saleRows.map((row) => [String(row._id), row]));
  const openingPaidByCustomer = new Map(openingRows.map((row) => [String(row._id), row.paidPoisha]));
  const customerById = new Map(customers.map((c) => [String(c._id), c]));

  const dues = [];
  for (const id of requested) {
    const customer = customerById.get(String(id));
    if (!customer) continue; // foreign / nonexistent id: omitted (see above)
    const sales = saleByCustomer.get(String(id));
    const openingDuePoisha = customer.openingDuePoisha ?? 0;
    const openingDueRemainingPoisha = Math.max(0, openingDuePoisha - (openingPaidByCustomer.get(String(id)) ?? 0));
    dues.push({
      customerId: customer._id,
      salesCount: sales?.salesCount ?? 0,
      salesWithDue: sales?.salesWithDue ?? 0,
      totalSoldPoisha: sales?.totalSoldPoisha ?? 0,
      totalPaidPoisha: sales?.totalPaidPoisha ?? 0,
      openingDuePoisha,
      openingDuePaidPoisha: openingDuePoisha - openingDueRemainingPoisha,
      openingDueRemainingPoisha,
      // Total due = sale due + remaining আগের বাকি (same as getCustomerDue).
      outstandingDuePoisha: (sales?.saleDuePoisha ?? 0) + openingDueRemainingPoisha,
    });
  }
  return { dues };
};

/**
 * Record a payment against a customer's opening due (আগের বাকি).
 * Append-only Payment (sourceType 'opening_due'); idempotent by key;
 * never more than the remaining opening due.
 */
export const recordOpeningDuePayment = async ({ businessId, actorId, customerId, amountPoisha, amount, method = 'cash', idempotencyKey, reference, note, paidAt } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId);
  const actor = await requireActor(actorId, tenantId);
  const customer = await getCustomer(customerId, tenantId);
  const value = amountPoisha ?? amount;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ValidationError('টাকার পরিমাণ ঠিকভাবে দিন — ০-এর বেশি একটি পুরো টাকার অঙ্ক হতে হবে।', 'INVALID_AMOUNT');
  }
  if (!['cash', 'bkash', 'nagad', 'bank', 'other'].includes(method)) {
    throw new ValidationError('Payment-এর মাধ্যম ঠিকভাবে বেছে নিন (cash / bkash / nagad / bank)।', 'INVALID_METHOD');
  }
  const key = normalizeIdempotencyKey(idempotencyKey);
  const paidDate = paidAt ? new Date(paidAt) : undefined;
  if (paidDate && Number.isNaN(paidDate.getTime())) throw new ValidationError('তারিখ ঠিকভাবে দিন।', 'INVALID_DATE');

  const assertReplayMatches = (existing) => {
    if (existing.sourceType !== 'opening_due' || String(existing.customerId) !== String(customer._id) || existing.amount !== value) {
      throw new ConflictError('এই payment আগেই অন্য তথ্য দিয়ে জমা হয়েছে। আবার চেষ্টা করুন।', 'IDEMPOTENCY_CONFLICT');
    }
  };

  try {
    return await inTransaction(async (session) => {
      const existing = await Payment.findOne({ businessId: tenantId, idempotencyKey: key }).session(session).lean();
      if (existing) {
        assertReplayMatches(existing);
        return { payment: existing, idempotentReplay: true };
      }
      // Serialize concurrent opening-due payments for this customer on the
      // customer document itself (same pattern as sale/purchase payments,
      // which write the Sale/Purchase doc in their transaction). Without a
      // shared-document write, two concurrent payments with different
      // idempotency keys both read the same remaining balance from their
      // snapshots, both pass the check below, and over-collect — the clamp
      // in opening-due.js then hides the excess. Bumping `__v` here makes
      // the loser fail with a WriteConflict; `withTransaction` (kernel
      // transaction.js) retries the whole callback on that transient error,
      // so the retry re-reads the winner's committed payment and either
      // replays (same key), rechecks against the reduced remaining balance
      // and fails cleanly (different key, no longer fits), or proceeds
      // (different key, still fits). No cached balance is stored: the
      // Payment ledger stays the only source of truth.
      const touched = await Customer.updateOne(
        { _id: customer._id, businessId: tenantId },
        { $inc: { __v: 1 } },
        { session },
      );
      if (touched.matchedCount !== 1) throw new NotFoundError('Customer not found.', 'CUSTOMER_NOT_FOUND');
      const opening = (await openingDueByCustomer(tenantId, { customerIds: [customer._id], session })).get(String(customer._id));
      const remaining = opening?.openingDueRemainingPoisha ?? 0;
      if (remaining <= 0) throw new ValidationError('এই customer-এর আগের বাকি নেই।', 'NO_OPENING_DUE');
      if (value > remaining) {
        throw new ValidationError(`আগের বাকি আছে ${remaining / 100} টাকা — তার বেশি টাকা নেওয়া যাবে না।`, 'AMOUNT_EXCEEDS_OPENING_DUE');
      }
      const [payment] = await Payment.create([{
        businessId: tenantId, sourceType: 'opening_due', customerId: customer._id,
        amount: value, method, reference, note, paidAt: paidDate,
        receivedBy: actor, idempotencyKey: key,
      }], { session, ordered: true });
      return { payment, idempotentReplay: false, openingDueRemainingPoisha: remaining - value };
    });
  } catch (error) {
    // Unique-index backstop (mirrors kernel runIdempotently): a concurrent
    // same-key insert that committed outside this transaction's snapshot
    // surfaces as 11000 instead of a WriteConflict. Reconcile it as an
    // idempotent replay / conflict instead of leaking a raw duplicate-key
    // error. Any other error (incl. the clean validation failures above)
    // propagates unchanged.
    if (error?.code !== 11000) throw error;
    const existing = await Payment.findOne({ businessId: tenantId, idempotencyKey: key }).lean();
    if (!existing) throw error;
    assertReplayMatches(existing);
    return { payment: existing, idempotentReplay: true };
  }
};

/**
 * Read-only per-customer cylinder custody ("বোতল বাইরে"): bottles that left
 * the godown with a customer's sales and have not come back as returned
 * empties. Derived purely from `Sale` lines — for every non-cancelled sale
 * line, bottles out = quantity − returnedEmptyQty (absent returnedEmptyQty
 * on historical rows counts as 0 returned). Grouped by the line's own
 * brand + size, exactly as the sale recorded them. Never mutates anything.
 */
const custodyFromSales = (sales) => {
  const byKey = new Map();
  let totalOut = 0;
  let oldest = null;
  for (const sale of sales) {
    if (sale.status === 'cancelled') continue;
    let saleOut = 0;
    for (const item of sale.items ?? []) {
      if (item.kind === 'accessory') continue; // accessories never come back as empties
      const net = (item.quantity ?? 0) - (item.returnedEmptyQty ?? 0);
      if (net <= 0) continue;
      saleOut += net;
      const key = `${item.brand}::${item.cylinderSizeKg}`;
      const entry = byKey.get(key) ?? { brand: item.brand, cylinderSizeKg: item.cylinderSizeKg, count: 0 };
      entry.count += net;
      byKey.set(key, entry);
    }
    if (saleOut > 0) {
      totalOut += saleOut;
      const when = sale.saleDate ?? sale.createdAt;
      if (when && (!oldest || when < oldest)) oldest = when;
    }
  }
  return { totalOut, breakdown: [...byKey.values()].sort((a, b) => b.count - a.count), oldestOutDate: oldest };
};

/** One customer's cylinder custody: total bottles out + per brand/size breakdown. */
export const getCustomerCustody = async ({ businessId, customerId, session } = {}) => {
  const customer = await getCustomer(customerId, businessId, { session });
  const tenantId = requireTenant(businessId);
  const sales = await Sale.find({ businessId: tenantId, customerId: customer._id })
    .select('items status saleDate createdAt').session(session ?? null).lean();
  const { totalOut, breakdown, oldestOutDate } = custodyFromSales(sales);
  return { customerId: customer._id, totalOut, breakdown, oldestOutDate };
};

/**
 * Every customer who currently has bottles out, oldest-first (the customer
 * whose bottles have been out longest comes first — the bottle equivalent
 * of the oldest-first due list). Read-only; derived from `Sale` lines.
 */
export const listBottlesOut = async ({ businessId, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const sales = await Sale.find({ businessId: tenantId, customerId: { $exists: true, $ne: null }, status: { $ne: 'cancelled' } })
    .select('customerId items status saleDate createdAt').session(session ?? null).lean();
  const byCustomer = new Map();
  for (const sale of sales) {
    const key = String(sale.customerId);
    if (!byCustomer.has(key)) byCustomer.set(key, []);
    byCustomer.get(key).push(sale);
  }
  const rows = [];
  for (const [customerId, customerSales] of byCustomer) {
    const { totalOut, breakdown, oldestOutDate } = custodyFromSales(customerSales);
    if (totalOut <= 0) continue;
    const customer = await Customer.findOne({ _id: customerId, businessId: tenantId })
      .select('name phone mobile status').session(session ?? null).lean();
    if (!customer) continue;
    rows.push({
      customerId, name: customer.name, phone: customer.mobile ?? customer.phone ?? null,
      status: customer.status, totalOut, breakdown, oldestOutDate,
    });
  }
  rows.sort((a, b) => new Date(a.oldestOutDate ?? 0) - new Date(b.oldestOutDate ?? 0));
  return { customers: rows, totalBottlesOut: rows.reduce((sum, row) => sum + row.totalOut, 0) };
};

/**
 * Read-only customer due reconciliation. Recomputes each Sale's paid/due from
 * append-only `Payment` records + `Sale.total` and compares to cached
 * `Sale.paidAmount/dueAmount`, plus aggregate outstanding due. Does NOT trust
 * inconsistent cached due silently; `matches=false` on drift. NO auto-repair,
 * backfill, or financial mutation. Tenant-safe.
 */
export const reconcileCustomerDue = async ({ businessId, customerId, session } = {}) => {
  const customer = await getCustomer(customerId, businessId, { session });
  const tenantId = requireTenant(businessId);
  const filter = { businessId: tenantId, customerId: customer._id };
  const sales = await Sale.find(filter).session(session ?? null).lean();

  // append-only Payment per sale (tenant-scoped); read-only
  const saleIds = sales.map((s) => s._id);
  const payments = saleIds.length
    ? await Payment.find({ businessId: tenantId, saleId: { $in: saleIds } }).select('saleId amount').session(session ?? null).lean()
    : [];
  const paidBySale = new Map();
  for (const payment of payments) {
    const key = String(payment.saleId);
    paidBySale.set(key, (paidBySale.get(key) ?? 0) + payment.amount);
  }

  let totalSoldPoisha = 0; let totalPaidPoisha = 0;
  let storedOutstandingDuePoisha = 0; let recomputedOutstandingDuePoisha = 0;
  let storedPaidPoisha = 0; let salesWithDue = 0; let cacheMatches = true;
  const driftedSales = [];

  for (const sale of sales) {
    const recomputedPaid = paidBySale.get(String(sale._id)) ?? 0;
    const recomputedDue = sale.total - recomputedPaid;
    totalSoldPoisha += sale.total;
    totalPaidPoisha += recomputedPaid;
    recomputedOutstandingDuePoisha += recomputedDue;
    storedOutstandingDuePoisha += sale.dueAmount;
    storedPaidPoisha += sale.paidAmount;
    if (recomputedDue > 0) salesWithDue += 1;
    if (sale.paidAmount !== recomputedPaid || sale.dueAmount !== recomputedDue) {
      cacheMatches = false;
      driftedSales.push({ saleId: sale._id, storedPaid: sale.paidAmount, recomputedPaid, storedDue: sale.dueAmount, recomputedDue });
    }
  }

  return {
    customerId: customer._id, salesCount: sales.length, salesWithDue,
    totalSoldPoisha, totalPaidPoisha,
    // read-only reconciliation; NOT silently trusting cached due
    storedOutstandingDuePoisha, recomputedOutstandingDuePoisha, storedPaidPoisha,
    cacheMatches, matches: cacheMatches && storedOutstandingDuePoisha === recomputedOutstandingDuePoisha, driftedSales,
  };
};
