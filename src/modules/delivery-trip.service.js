/**
 * Van Load / Delivery Trip service (ভ্যান হিসাব).
 *
 * Flow: load (fullQty godown -> van, stock deducted) -> close with
 * returned full + empty returned + cash/due (stock credited back,
 * sold + mismatch computed) or cancel an open trip (full load returns).
 *
 * Rules:
 *  - Tenant-scoped; businessId/actorId/role come from verified auth,
 *    never the request body.
 *  - Staff: own trips only (create for self, close/cancel/list own).
 *    Owner/admin: any trip, may load for a named staff or free driver.
 *  - Stock moves are atomic $inc with $gte guard inside a transaction,
 *    with append-only StockMovement rows (van_load / van_return).
 *  - Double-close / close-after-cancel blocked; returnedFull > loaded
 *    blocked; negatives blocked. Load + close are idempotent by key.
 *  - Trip hisab is standalone: app sales recorded by the same staff
 *    during the trip window are COUNTED and shown for cross-check, but
 *    they already moved stock themselves — the close form remains the
 *    van hisab of record.
 */
import mongoose from 'mongoose';
import BusinessMember from './business-member.model.js';
import DeliveryTrip from './delivery-trip.model.js';
import Product from './product.model.js';
import Sale from './sale.model.js';
import Stock from './stock.model.js';
import StockMovement from './stock-movement.model.js';
import User from './user.model.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import { inTransaction, normalizeIdempotencyKey, requireObjectId } from '../kernel/index.js';
import { productLabel } from './product-label.js';
import ExpenseCategory from './expense-category.model.js';
import { createExpense } from './expense.service.js';

export const VAN_EXPENSE_CATEGORY = 'ভ্যান খরচ';
const EXPENSE_KINDS = { transport: 'ভ্যান ভাড়া/তেল', food: 'খাবার', other: 'অন্যান্য খরচ' };

const MAX_QTY = 100000;
const isQty = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_QTY;
const isPoisha = (v) => Number.isSafeInteger(v) && v >= 0;

const requireRole = (role) => {
  if (!['owner', 'admin', 'staff'].includes(role)) throw new ForbiddenError('Insufficient business role.', 'INSUFFICIENT_ROLE');
  return role;
};

const stockFilter = (businessId, productId) => ({ businessId, productId, warehouseId: null });

/** Atomic bucket delta with no-negative guard (mirrors inventory.service). */
const bucketDelta = async ({ businessId, productId, field, delta, session }) => {
  const query = stockFilter(businessId, productId);
  if (delta < 0) query[field] = { $gte: -delta };
  const updated = await Stock.findOneAndUpdate(
    query,
    { $inc: { [field]: delta, version: 1 } },
    { returnDocument: 'after', session, runValidators: true },
  );
  if (!updated) {
    throw new ConflictError('গোডাউনে এত ভরা সিলিন্ডার নেই — stock কম আছে।', 'INSUFFICIENT_STOCK');
  }
  return updated;
};

const movement = ({ businessId, productId, type, bucket, direction, quantity, trip, actorId, keySuffix, note }) => ({
  businessId,
  productId,
  warehouseId: null,
  movementType: type,
  quantity,
  stockBucket: bucket,
  direction,
  sourceType: 'delivery_trip',
  sourceId: trip._id,
  reference: `Van trip · ${trip.driverName}`,
  note,
  createdBy: actorId,
  idempotencyKey: keySuffix,
});

export const tripSummary = (trip) => {
  const items = trip.items ?? [];
  const totalLoaded = items.reduce((s, i) => s + i.loadedQty, 0);
  const totalReturnedFull = items.reduce((s, i) => s + (i.returnedFullQty ?? 0), 0);
  const totalEmptyReturned = items.reduce((s, i) => s + (i.emptyReturnedQty ?? 0), 0);
  const totalSold = trip.status === 'closed'
    ? items.reduce((s, i) => s + (i.soldQty ?? 0), 0)
    : totalLoaded - totalReturnedFull;
  return { totalLoaded, totalReturnedFull, totalEmptyReturned, totalSold };
};

const present = (trip) => {
  const obj = typeof trip.toObject === 'function' ? trip.toObject() : { ...trip };
  return { ...obj, summary: tripSummary(obj) };
};

const ownTripFilter = (actorId) => ({ $or: [{ staffUserId: actorId }, { createdBy: actorId }] });

/** Start a trip: deduct loaded full cylinders from godown stock. */
export const startTrip = async ({ businessId, actorId, role, staffUserId, driverName, items, note, idempotencyKey } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const actor = requireObjectId(actorId, 'actor id');
  requireRole(role);
  const key = normalizeIdempotencyKey(idempotencyKey);

  if (!Array.isArray(items) || items.length === 0 || items.length > 20) {
    throw new ValidationError('কমপক্ষে একটা পণ্য load দিতে হবে।', 'INVALID_ITEMS');
  }
  // Merge duplicate product lines.
  const merged = new Map();
  for (const item of items) {
    const productId = String(requireObjectId(item?.productId, 'product id'));
    if (!isQty(item?.loadedQty) || item.loadedQty < 1) {
      throw new ValidationError('Load-এর পরিমাণ ১ বা তার বেশি হতে হবে।', 'INVALID_QUANTITY');
    }
    merged.set(productId, (merged.get(productId) ?? 0) + item.loadedQty);
  }

  return inTransaction(async (session) => {
    const existing = await DeliveryTrip.findOne({ businessId: tenantId, idempotencyKey: key }).session(session);
    if (existing) return { trip: present(existing), idempotentReplay: true };

    // Resolve who is taking the van.
    let tripStaffId = null;
    let name = typeof driverName === 'string' ? driverName.trim() : '';
    if (role === 'staff') {
      // Staff load only for themselves — never in someone else's name.
      tripStaffId = actor;
      const me = await User.findById(actor).select('name').session(session).lean();
      name = me?.name?.trim() || name || 'Staff';
    } else if (staffUserId) {
      tripStaffId = requireObjectId(staffUserId, 'staff id');
      const member = await BusinessMember.findOne({ businessId: tenantId, userId: tripStaffId, status: 'active' }).session(session).lean();
      if (!member) throw new NotFoundError('এই staff এই business-এ নেই।', 'STAFF_NOT_FOUND');
      if (!name) {
        const user = await User.findById(tripStaffId).select('name').session(session).lean();
        name = user?.name?.trim() || '';
      }
    }
    if (!name) throw new ValidationError('কার নামে load যাচ্ছে, নামটা লিখুন।', 'DRIVER_NAME_REQUIRED');
    if (name.length > 120) throw new ValidationError('নামটা অনেক বড়।', 'STRING_TOO_LONG');

    const tripItems = [];
    for (const [productId, loadedQty] of merged) {
      const product = await Product.findOne({ _id: productId, businessId: tenantId, status: 'active' }).session(session).lean();
      if (!product) throw new NotFoundError('পণ্যটা পাওয়া যায়নি।', 'PRODUCT_NOT_FOUND');
      if (product.kind !== 'lpg_cylinder') {
        throw new ValidationError('ভ্যান load-এ শুধু গ্যাস সিলিন্ডার যাবে।', 'NOT_A_CYLINDER');
      }
      tripItems.push({
        productId: product._id,
        productLabel: productLabel(product),
        loadedQty,
        unitSellingPricePoisha: product.sellingPrice ?? 0,
      });
    }

    const [trip] = await DeliveryTrip.create([{
      businessId: tenantId,
      staffUserId: tripStaffId,
      driverName: name,
      items: tripItems,
      status: 'open',
      openedAt: new Date(),
      createdBy: actor,
      note: typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : undefined,
      idempotencyKey: key,
    }], { session });

    const movements = [];
    for (const item of trip.items) {
      await bucketDelta({ businessId: tenantId, productId: item.productId, field: 'fullQty', delta: -item.loadedQty, session });
      movements.push(movement({
        businessId: tenantId, productId: item.productId, type: 'van_load', bucket: 'full', direction: 'out',
        quantity: item.loadedQty, trip, actorId: actor,
        keySuffix: `${key}#load:${item._id}`, note: 'Van load — full cylinders out.',
      }));
    }
    await StockMovement.create(movements, { session, ordered: true });
    return { trip: present(trip), idempotentReplay: false };
  });
};

const loadTripForActor = async ({ businessId, actorId, role, tripId, session }) => {
  const filter = { _id: requireObjectId(tripId, 'trip id'), businessId };
  if (role === 'staff') Object.assign(filter, ownTripFilter(actorId));
  const trip = await DeliveryTrip.findOne(filter).session(session ?? null);
  if (!trip) throw new NotFoundError('এই van trip-টা পাওয়া যায়নি।', 'TRIP_NOT_FOUND');
  return trip;
};

/** Close a trip: returns to stock + sold/mismatch hisab. */
export const closeTrip = async ({ businessId, actorId, role, tripId, items, cashCollectedPoisha = 0, dueGivenPoisha = 0, expenses = [], addExpenseToMain = false, note, idempotencyKey } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const actor = requireObjectId(actorId, 'actor id');
  requireRole(role);
  const key = idempotencyKey ? normalizeIdempotencyKey(idempotencyKey) : undefined;
  if (!isPoisha(cashCollectedPoisha) || !isPoisha(dueGivenPoisha)) {
    throw new ValidationError('টাকার পরিমাণ ঠিক করে লিখুন।', 'INVALID_AMOUNT');
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new ValidationError('ফেরতের হিসাব দিতে হবে।', 'INVALID_ITEMS');
  }
  const byProduct = new Map();
  for (const item of items) {
    const productId = String(requireObjectId(item?.productId, 'product id'));
    if (!isQty(item?.returnedFullQty) || !isQty(item?.emptyReturnedQty)) {
      throw new ValidationError('ভরা ফেরত / খালি ফেরত ০ বা তার বেশি হতে হবে।', 'INVALID_QUANTITY');
    }
    byProduct.set(productId, { returnedFullQty: item.returnedFullQty, emptyReturnedQty: item.emptyReturnedQty });
  }
  // Trip খরচ lines: transport (ভাড়া/তেল) / food / other, amount + note.
  if (!Array.isArray(expenses) || expenses.length > 10) {
    throw new ValidationError('খরচের হিসাব ঠিক করে দিন।', 'INVALID_EXPENSES');
  }
  const expenseLines = [];
  for (const line of expenses) {
    if (!EXPENSE_KINDS[line?.kind] || !isPoisha(line?.amountPoisha)) {
      throw new ValidationError('খরচের পরিমাণ ঠিক করে লিখুন।', 'INVALID_EXPENSES');
    }
    if (line.amountPoisha === 0) continue;
    expenseLines.push({
      kind: line.kind,
      amountPoisha: line.amountPoisha,
      note: typeof line.note === 'string' && line.note.trim() ? line.note.trim().slice(0, 200) : undefined,
    });
  }
  const totalExpensePoisha = expenseLines.reduce((s, l) => s + l.amountPoisha, 0);

  return inTransaction(async (session) => {
    const trip = await loadTripForActor({ businessId: tenantId, actorId: actor, role, tripId, session });
    if (trip.status === 'closed') {
      if (key && trip.closeIdempotencyKey === key) return { trip: present(trip), idempotentReplay: true };
      throw new ConflictError('এই trip-এর হিসাব আগেই শেষ করা হয়েছে।', 'TRIP_ALREADY_CLOSED');
    }
    if (trip.status === 'cancelled') {
      throw new ConflictError('এই trip বাতিল করা — হিসাব শেষ করা যাবে না।', 'TRIP_CANCELLED');
    }

    let expectedAmountPoisha = 0;
    const movements = [];
    for (const item of trip.items) {
      const back = byProduct.get(String(item.productId));
      if (!back) throw new ValidationError(`"${item.productLabel}"-এর ফেরতের হিসাব দেওয়া হয়নি।`, 'MISSING_RETURN');
      if (back.returnedFullQty > item.loadedQty) {
        throw new ValidationError(`"${item.productLabel}": load ছিল ${item.loadedQty}টা, ভরা ফেরত তার বেশি হতে পারে না।`, 'RETURN_EXCEEDS_LOAD');
      }
      item.returnedFullQty = back.returnedFullQty;
      item.emptyReturnedQty = back.emptyReturnedQty;
      item.soldQty = item.loadedQty - back.returnedFullQty;
      expectedAmountPoisha += item.soldQty * (item.unitSellingPricePoisha ?? 0);

      if (back.returnedFullQty > 0) {
        await bucketDelta({ businessId: tenantId, productId: item.productId, field: 'fullQty', delta: back.returnedFullQty, session });
        movements.push(movement({
          businessId: tenantId, productId: item.productId, type: 'van_return', bucket: 'full', direction: 'in',
          quantity: back.returnedFullQty, trip, actorId: actor,
          keySuffix: `${trip.idempotencyKey ?? trip._id}#return-full:${item._id}`, note: 'Van return — unsold full cylinders back.',
        }));
      }
      if (back.emptyReturnedQty > 0) {
        // Empty stock row may not exist yet for this product — upsert it
        // with ALL buckets present (the accessory newQty crash lesson).
        await Stock.findOneAndUpdate(
          stockFilter(tenantId, item.productId),
          {
            $inc: { emptyQty: back.emptyReturnedQty, version: 1 },
            $setOnInsert: { fullQty: 0, damagedQty: 0, rejectedQty: 0, newQty: 0, accessoryQty: 0 },
          },
          { upsert: true, returnDocument: 'after', session, runValidators: true },
        );
        movements.push(movement({
          businessId: tenantId, productId: item.productId, type: 'van_return', bucket: 'empty', direction: 'in',
          quantity: back.emptyReturnedQty, trip, actorId: actor,
          keySuffix: `${trip.idempotencyKey ?? trip._id}#return-empty:${item._id}`, note: 'Van return — empty cylinders collected.',
        }));
      }
    }
    if (movements.length) await StockMovement.create(movements, { session, ordered: true });

    const summary = tripSummary(trip);

    // Post trip খরচ into main Expenses (category ভ্যান খরচ) ONLY when the
    // dealer explicitly chose হ্যাঁ on close (addExpenseToMain === true).
    // Default: খরচ stays on the trip record only — never auto-added.
    // Same transaction; idempotency key per trip+kind prevents doubles.
    const postToMain = addExpenseToMain === true && expenseLines.length > 0;
    if (postToMain) {
      await ExpenseCategory.updateOne(
        { businessId: tenantId, nameKey: VAN_EXPENSE_CATEGORY.toLowerCase() },
        { $setOnInsert: { businessId: tenantId, name: VAN_EXPENSE_CATEGORY, nameKey: VAN_EXPENSE_CATEGORY.toLowerCase(), isDefault: false, status: 'active', createdBy: actor } },
        { upsert: true, session, runValidators: true },
      );
      const category = await ExpenseCategory.findOne({ businessId: tenantId, nameKey: VAN_EXPENSE_CATEGORY.toLowerCase() }).session(session).lean();
      for (const line of expenseLines) {
        await createExpense({
          businessId: tenantId,
          actorId: actor,
          categoryId: category._id,
          amountPoisha: line.amountPoisha,
          method: 'cash',
          note: `ভ্যান হিসাব · ${trip.driverName} · ${EXPENSE_KINDS[line.kind]}${line.note ? ` · ${line.note}` : ''}`,
          reference: `Van trip ${trip._id}`,
          idempotencyKey: `van-trip:${trip._id}:expense:${line.kind}`,
          session,
        });
      }
    }

    trip.status = 'closed';
    trip.closedAt = new Date();
    trip.closedBy = actor;
    trip.expenses = expenseLines;
    trip.totalExpensePoisha = totalExpensePoisha;
    trip.expensePostedToMain = postToMain;
    trip.cashCollectedPoisha = cashCollectedPoisha;
    trip.dueGivenPoisha = dueGivenPoisha;
    trip.expectedAmountPoisha = expectedAmountPoisha;
    // জমা দেওয়ার টাকা = বিক্রির টাকা − বাকি − খরচ.
    trip.expectedDepositPoisha = expectedAmountPoisha - dueGivenPoisha - totalExpensePoisha;
    trip.cashDifferencePoisha = cashCollectedPoisha - trip.expectedDepositPoisha;
    trip.emptyDifferenceQty = summary.totalEmptyReturned - summary.totalSold;
    if (key) trip.closeIdempotencyKey = key;
    if (typeof note === 'string' && note.trim()) trip.note = note.trim().slice(0, 500);
    await trip.save({ session });

    // Cross-check only: app sales this staff recorded while out.
    let recordedSales = { count: 0, amountPoisha: 0 };
    if (trip.staffUserId) {
      const sales = await Sale.find({
        businessId: tenantId, createdBy: trip.staffUserId,
        createdAt: { $gte: trip.openedAt, $lte: trip.closedAt },
      }).select('total').session(session).lean();
      recordedSales = { count: sales.length, amountPoisha: sales.reduce((s, x) => s + (x.total ?? 0), 0) };
    }
    return { trip: { ...present(trip), recordedSales }, idempotentReplay: false };
  });
};

/** Cancel an open trip (mistake load): everything returns to godown. */
export const cancelTrip = async ({ businessId, actorId, role, tripId } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const actor = requireObjectId(actorId, 'actor id');
  requireRole(role);
  return inTransaction(async (session) => {
    const trip = await loadTripForActor({ businessId: tenantId, actorId: actor, role, tripId, session });
    if (trip.status !== 'open') {
      throw new ConflictError('শুধু চলমান trip বাতিল করা যায়।', 'TRIP_NOT_OPEN');
    }
    const movements = [];
    for (const item of trip.items) {
      await bucketDelta({ businessId: tenantId, productId: item.productId, field: 'fullQty', delta: item.loadedQty, session });
      movements.push(movement({
        businessId: tenantId, productId: item.productId, type: 'van_return', bucket: 'full', direction: 'in',
        quantity: item.loadedQty, trip, actorId: actor,
        keySuffix: `${trip.idempotencyKey ?? trip._id}#cancel:${item._id}`, note: 'Van trip cancelled — load returned.',
      }));
    }
    await StockMovement.create(movements, { session, ordered: true });
    trip.status = 'cancelled';
    trip.closedAt = new Date();
    trip.closedBy = actor;
    await trip.save({ session });
    return { trip: present(trip) };
  });
};

/** List trips (staff: own only) + today summary. Newest first. */
export const listTrips = async ({ businessId, actorId, role, status, limit = 50 } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const actor = requireObjectId(actorId, 'actor id');
  requireRole(role);
  const filter = { businessId: tenantId };
  if (role === 'staff') Object.assign(filter, ownTripFilter(actor));
  if (['open', 'closed', 'cancelled'].includes(status)) filter.status = status;
  const safeLimit = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 100) : 50;
  const trips = await DeliveryTrip.find(filter).sort({ openedAt: -1 }).limit(safeLimit).lean();

  // Today (Dhaka) summary over trips opened today.
  const dhakaNow = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const dayStart = new Date(Date.UTC(dhakaNow.getUTCFullYear(), dhakaNow.getUTCMonth(), dhakaNow.getUTCDate()) - 6 * 60 * 60 * 1000);
  const todayFilter = { businessId: tenantId, openedAt: { $gte: dayStart } };
  if (role === 'staff') Object.assign(todayFilter, ownTripFilter(actor));
  const todayTrips = await DeliveryTrip.find(todayFilter).lean();
  const today = { trips: todayTrips.length, open: 0, loaded: 0, sold: 0, emptyBack: 0, cashPoisha: 0, expensePoisha: 0 };
  for (const trip of todayTrips) {
    const s = tripSummary(trip);
    if (trip.status === 'open') today.open += 1;
    if (trip.status !== 'cancelled') today.loaded += s.totalLoaded;
    if (trip.status === 'closed') {
      today.sold += s.totalSold;
      today.emptyBack += s.totalEmptyReturned;
      today.cashPoisha += trip.cashCollectedPoisha ?? 0;
      today.expensePoisha += trip.totalExpensePoisha ?? 0;
    }
  }
  return { trips: trips.map(present), today };
};
