/**
 * Platform Admin (SaaS owner layer).
 *
 * Everything here sits behind `requirePlatformAdmin` (platformRole
 * 'super_admin', DB-rechecked per request) — it is the platform owner's
 * view across ALL tenants, never a tenant capability. Reads are
 * cross-tenant by design; the only writes are manual-payment claim
 * reviews (approve completes the payment and extends the subscription
 * through the SAME completion path as a verified gateway payment;
 * reject fails the payment and extends nothing).
 *
 * Money stays integer poisha; payment rows stay append-only (a review
 * only moves the one-way claim fields). Subscription status is always
 * the LIVE effective status (a lapsed trial/active reads `expired`),
 * computed exactly as the tenant's own subscription read computes it.
 */
import Brand from './brand.model.js';
import Business from './business.model.js';
import BusinessMember from './business-member.model.js';
import Counter from './counter.model.js';
import Customer from './customer.model.js';
import CylinderSize from './cylinder-size.model.js';
import DeliveryTrip from './delivery-trip.model.js';
import Expense from './expense.model.js';
import ExpenseCategory from './expense-category.model.js';
import Notification from './notification.model.js';
import Payment from './payment.model.js';
import Product from './product.model.js';
import Purchase from './purchase.model.js';
import RefillBatch from './refill-batch.model.js';
import RefillIssueResolution from './refill-issue-resolution.model.js';
import RefillRate from './refill-rate.model.js';
import RefillReceipt from './refill-receipt.model.js';
import RefillReplacementReceipt from './refill-replacement-receipt.model.js';
import Sale from './sale.model.js';
import Stock from './stock.model.js';
import StockMovement from './stock-movement.model.js';
import Subscription from './subscription.model.js';
import SubscriptionPayment from './subscription-payment.model.js';
import Supplier from './supplier.model.js';
import SupplierPayment from './supplier-payment.model.js';
import User from './user.model.js';
import { getDealerActivityProof } from './presence.service.js';
import Warehouse from './warehouse.model.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { inTransaction, requireObjectId } from '../kernel/index.js';
import {
  addMonthsDhaka,
  completeSubscriptionPayment,
  ensureSubscription,
  getSubscription,
  toPaymentDto,
  toSubscriptionDto,
} from './subscription.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
// Asia/Dhaka is a fixed UTC+06:00 offset (no DST) — same arithmetic the
// subscription service uses for calendar months.
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The shared one-click demo account. Its business is example data, kept
// in its OWN admin section and excluded from real dealer/trial/paid/
// revenue numbers so the platform picture is never inflated by demo.
export const DEMO_OWNER_EMAIL = 'demo@gashisab.app';
const isDemoOwner = (owner) => owner?.email?.toLowerCase() === DEMO_OWNER_EMAIL;

const demoBusinessIds = async () => {
  const demoUsers = await User.find({ email: DEMO_OWNER_EMAIL }).select('_id').lean();
  if (demoUsers.length === 0) return [];
  const members = await BusinessMember.find({
    userId: { $in: demoUsers.map((u) => u._id) }, role: 'owner',
  }).select('businessId').lean();
  return members.map((m) => m.businessId);
};

const dhakaMonthStart = (date) => {
  const shifted = new Date(date.getTime() + DHAKA_OFFSET_MS);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1) - DHAKA_OFFSET_MS);
};

/**
 * Live subscription DTO for a business. When the row is missing (only
 * possible for rows created outside the API), synthesize the same
 * backfill view `ensureSubscription` would persist — trial anchored at
 * the business's own creation time — without writing anything.
 */
const subscriptionDtoFor = (business, row, now) => {
  if (row) return toSubscriptionDto(row, now);
  const start = business.createdAt ?? now;
  const end = addMonthsDhaka(start, 1);
  return toSubscriptionDto({
    status: 'trial',
    trialEndsAt: end,
    currentPeriodStart: start,
    currentPeriodEnd: end,
    createdAt: start,
  }, now);
};

/** Owner membership + user for each business id, in one batched lookup. */
const ownersFor = async (businessIds) => {
  if (businessIds.length === 0) return new Map();
  const members = await BusinessMember.find({ businessId: { $in: businessIds }, role: 'owner' })
    .sort({ status: 1, createdAt: 1 })
    .lean();
  const ownerByBusiness = new Map();
  for (const member of members) {
    const key = String(member.businessId);
    if (!ownerByBusiness.has(key)) ownerByBusiness.set(key, member);
  }
  const userIds = [...ownerByBusiness.values()].map((member) => member.userId);
  const users = await User.find({ _id: { $in: userIds } }).select('_id name email').lean();
  const userById = new Map(users.map((user) => [String(user._id), user]));
  return new Map([...ownerByBusiness.entries()].map(([key, member]) => {
    const user = userById.get(String(member.userId));
    return [key, user ? { userId: String(user._id), name: user.name, email: user.email } : null];
  }));
};

const subscriptionsFor = async (businessIds) => {
  if (businessIds.length === 0) return new Map();
  const rows = await Subscription.find({ businessId: { $in: businessIds } }).lean();
  return new Map(rows.map((row) => [String(row.businessId), row]));
};

const businessListDto = (business, owner, subscriptionRow, now) => ({
  businessId: String(business._id),
  name: business.name,
  businessStatus: business.status,
  deletedAt: business.deletedAt ?? null,
  ownerName: owner?.name ?? null,
  ownerEmail: owner?.email ?? null,
  ownerPhone: business.contact?.phone ?? null,
  isDemo: isDemoOwner(owner),
  createdAt: business.createdAt,
  subscription: (() => {
    const dto = subscriptionDtoFor(business, subscriptionRow, now);
    return {
      status: dto.status,
      isTrial: dto.isTrial,
      currentPeriodEnd: dto.currentPeriodEnd,
      daysLeft: dto.daysLeft,
    };
  })(),
});

// ---------- overview ----------

export const getAdminOverview = async ({ now = new Date() } = {}) => {
  const monthStart = dhakaMonthStart(now);
  const nextMonthStart = addMonthsDhaka(monthStart, 1);
  const since30Days = new Date(now.getTime() - 30 * DAY_MS);
  const demoIds = await demoBusinessIds();
  const notDemo = { businessId: { $nin: demoIds } };
  const [
    totalBusinesses,
    demoBusinesses,
    totalUsers,
    trialsActive,
    paidActive,
    expired,
    paymentsAgg,
    paymentsTotalAgg,
    signupsLast30Days,
    recent,
    recentDemo,
  ] = await Promise.all([
    Business.countDocuments({ status: { $ne: 'deleted' }, _id: { $nin: demoIds } }),
    Business.countDocuments({ status: { $ne: 'deleted' }, _id: { $in: demoIds } }),
    User.countDocuments({ email: { $ne: DEMO_OWNER_EMAIL } }),
    Subscription.countDocuments({ ...notDemo, status: 'trial', currentPeriodEnd: { $gt: now } }),
    Subscription.countDocuments({ ...notDemo, status: 'active', currentPeriodEnd: { $gt: now } }),
    Subscription.countDocuments({ ...notDemo, currentPeriodEnd: { $lte: now } }),
    SubscriptionPayment.aggregate([
      { $match: { ...notDemo, status: 'completed', completedAt: { $gte: monthStart, $lt: nextMonthStart } } },
      { $group: { _id: null, total: { $sum: '$amountPoisha' } } },
    ]),
    SubscriptionPayment.aggregate([
      { $match: { ...notDemo, status: 'completed' } },
      { $group: { _id: null, total: { $sum: '$amountPoisha' } } },
    ]),
    User.countDocuments({ email: { $ne: DEMO_OWNER_EMAIL }, createdAt: { $gte: since30Days } }),
    Business.find({ status: { $ne: 'deleted' }, _id: { $nin: demoIds } }).sort({ createdAt: -1 }).limit(10).lean(),
    Business.find({ status: { $ne: 'deleted' }, _id: { $in: demoIds } }).sort({ createdAt: -1 }).limit(10).lean(),
  ]);

  const toRecent = async (rows) => {
    const ids = rows.map((b) => b._id);
    const [owners, subscriptions] = await Promise.all([ownersFor(ids), subscriptionsFor(ids)]);
    return rows.map((business) => {
      const dto = subscriptionDtoFor(business, subscriptions.get(String(business._id)), now);
      const owner = owners.get(String(business._id));
      return {
        businessId: String(business._id),
        name: business.name,
        ownerName: owner?.name ?? null,
        ownerEmail: owner?.email ?? null,
        ownerPhone: business.contact?.phone ?? null,
        isDemo: isDemoOwner(owner),
        createdAt: business.createdAt,
        subscriptionStatus: dto.status,
        isTrial: dto.isTrial,
        daysLeft: dto.daysLeft,
        currentPeriodEnd: dto.currentPeriodEnd,
      };
    });
  };
  const [recentBusinesses, demoBusinessesList] = await Promise.all([toRecent(recent), toRecent(recentDemo)]);

  return {
    stats: {
      totalBusinesses,
      realBusinesses: totalBusinesses,
      demoBusinesses,
      totalUsers,
      trialsActive,
      paidActive,
      expired,
      paymentsThisMonthPoisha: paymentsAgg[0]?.total ?? 0,
      paymentsTotalPoisha: paymentsTotalAgg[0]?.total ?? 0,
      signupsLast30Days,
    },
    recentBusinesses,
    demoBusinesses: demoBusinessesList,
  };
};

// ---------- businesses ----------

export const listAdminBusinesses = async ({ q, status, deleted, kind, now = new Date() } = {}) => {
  if (kind !== undefined && !['real', 'demo'].includes(kind)) {
    throw new ValidationError('Kind filter must be one of: real, demo.', 'INVALID_KIND_FILTER');
  }
  if (status !== undefined && !['trial', 'active', 'expired', 'cancelled'].includes(status)) {
    throw new ValidationError('Status filter must be one of: trial, active, expired, cancelled.', 'INVALID_SUBSCRIPTION_STATUS');
  }
  if (deleted !== undefined && deleted !== 'only') {
    throw new ValidationError('Deleted filter must be "only" when given.', 'INVALID_DELETED_FILTER');
  }
  // Soft-deleted dealers leave the default list; `deleted: 'only'`
  // lists exactly them (the restore / permanent-delete work queue).
  const filter = deleted === 'only' ? { status: 'deleted' } : { status: { $ne: 'deleted' } };
  if (typeof q === 'string' && q.trim()) {
    const re = new RegExp(escapeRegExp(q.trim()), 'i');
    const users = await User.find({ $or: [{ email: re }, { name: re }] }).select('_id').lean();
    const ownerMembers = await BusinessMember.find({
      userId: { $in: users.map((user) => user._id) },
      role: 'owner',
    }).select('businessId').lean();
    filter.$or = [
      { name: re },
      { 'contact.phone': re },
      { 'contact.email': re },
      { _id: { $in: ownerMembers.map((member) => member.businessId) } },
    ];
  }
  if (kind !== undefined) {
    const demoIds = await demoBusinessIds();
    filter._id = kind === 'demo' ? { $in: demoIds } : { $nin: demoIds };
  }
  const businesses = await Business.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const ids = businesses.map((business) => business._id);
  const [owners, subscriptions] = await Promise.all([ownersFor(ids), subscriptionsFor(ids)]);
  let dtos = businesses.map((business) => businessListDto(
    business,
    owners.get(String(business._id)),
    subscriptions.get(String(business._id)),
    now,
  ));
  if (status !== undefined) dtos = dtos.filter((dto) => dto.subscription.status === status);
  return dtos.slice(0, 100);
};

export const getAdminBusinessDetail = async ({ businessId, now = new Date() } = {}) => {
  const id = requireObjectId(businessId, 'business id');
  const business = await Business.findById(id).lean();
  if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
  const [owners, subscriptions, payments] = await Promise.all([
    ownersFor([business._id]),
    subscriptionsFor([business._id]),
    SubscriptionPayment.find({ businessId: id }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  const owner = owners.get(String(business._id));
  const monthStart = dhakaMonthStart(now);
  const [salesAgg, salesMonthAgg, stockAgg, staffCount, customerCount, lastSale, lastMovement] = await Promise.all([
    Sale.aggregate([
      { $match: { businessId: id, status: { $ne: 'cancelled' } } },
      { $group: { _id: null, count: { $sum: 1 }, totalPoisha: { $sum: '$total' }, paidPoisha: { $sum: '$paidAmount' }, duePoisha: { $sum: '$dueAmount' } } },
    ]),
    Sale.aggregate([
      { $match: { businessId: id, status: { $ne: 'cancelled' }, createdAt: { $gte: monthStart } } },
      { $group: { _id: null, count: { $sum: 1 }, totalPoisha: { $sum: '$total' } } },
    ]),
    Stock.aggregate([
      { $match: { businessId: id } },
      { $group: { _id: null, fullQty: { $sum: '$fullQty' }, emptyQty: { $sum: '$emptyQty' }, damagedQty: { $sum: '$damagedQty' }, newQty: { $sum: '$newQty' } } },
    ]),
    BusinessMember.countDocuments({ businessId: id, role: { $ne: 'owner' }, status: 'active' }),
    Customer.countDocuments({ businessId: id }),
    Sale.findOne({ businessId: id }).sort({ createdAt: -1 }).select('createdAt').lean(),
    StockMovement.findOne({ businessId: id }).sort({ createdAt: -1 }).select('createdAt').lean(),
  ]);
  const proof = await getDealerActivityProof({
    businessId: id, ownerUserId: owner?.userId, now,
  }).catch(() => null);
  const lastActiveAt = [proof?.lastSeenAt, lastSale?.createdAt, lastMovement?.createdAt, business.updatedAt]
    .filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] ?? null;
  return {
    isDemo: isDemoOwner(owner),
    activity: {
      salesCount: salesAgg[0]?.count ?? 0,
      salesTotalPoisha: salesAgg[0]?.totalPoisha ?? 0,
      salesPaidPoisha: salesAgg[0]?.paidPoisha ?? 0,
      salesDuePoisha: salesAgg[0]?.duePoisha ?? 0,
      salesThisMonthCount: salesMonthAgg[0]?.count ?? 0,
      salesThisMonthPoisha: salesMonthAgg[0]?.totalPoisha ?? 0,
      stock: {
        fullQty: stockAgg[0]?.fullQty ?? 0,
        emptyQty: stockAgg[0]?.emptyQty ?? 0,
        damagedQty: stockAgg[0]?.damagedQty ?? 0,
        newQty: stockAgg[0]?.newQty ?? 0,
      },
      staffCount,
      customerCount,
      lastActiveAt,
      online: proof?.online ?? false,
      lastLoginAt: proof?.lastLoginAt ?? null,
      entriesToday: proof?.entriesToday ?? 0,
      activeDays7: proof?.activeDays7 ?? 0,
      regular: proof?.regular ?? false,
      last7Days: proof?.last7Days ?? [],
    },
    business: {
      businessId: String(business._id),
      name: business.name,
      slug: business.slug,
      status: business.status,
      deletedAt: business.deletedAt ?? null,
      contact: {
        email: business.contact?.email ?? null,
        phone: business.contact?.phone ?? null,
      },
      address: business.address ?? {},
      createdAt: business.createdAt,
      updatedAt: business.updatedAt,
    },
    owner: owner
      ? { userId: owner.userId, name: owner.name, email: owner.email, phone: business.contact?.phone ?? null }
      : null,
    subscription: subscriptionDtoFor(business, subscriptions.get(String(business._id)), now),
    payments: payments.map(toPaymentDto),
  };
};

// ---------- manual payment claims ----------

const CLAIM_STATUSES = Object.freeze(['pending', 'approved', 'rejected']);

export const listAdminClaims = async ({ status } = {}) => {
  if (status !== undefined && !CLAIM_STATUSES.includes(status)) {
    throw new ValidationError('Claim status must be one of: pending, approved, rejected.', 'INVALID_CLAIM_STATUS');
  }
  const filter = status !== undefined
    ? { claimStatus: status }
    : { claimStatus: { $in: [...CLAIM_STATUSES] } };
  const payments = await SubscriptionPayment.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  const businessIds = [...new Map(payments.map((p) => [String(p.businessId), p.businessId])).values()];
  const businesses = await Business.find({ _id: { $in: businessIds } }).lean();
  const businessById = new Map(businesses.map((business) => [String(business._id), business]));
  const owners = await ownersFor(businessIds);
  return payments.map((payment) => {
    const business = businessById.get(String(payment.businessId));
    const owner = owners.get(String(payment.businessId));
    return {
      paymentId: String(payment._id),
      transactionId: payment.transactionId,
      businessId: String(payment.businessId),
      businessName: business?.name ?? null,
      ownerName: owner?.name ?? null,
      ownerEmail: owner?.email ?? null,
      ownerPhone: business?.contact?.phone ?? null,
      amountPoisha: payment.amountPoisha,
      months: payment.months,
      method: payment.method,
      payerName: payment.payerName ?? null,
      trxId: payment.trxId ?? null,
      senderNumber: payment.senderNumber ?? null,
      claimStatus: payment.claimStatus,
      reviewNote: payment.reviewNote ?? null,
      reviewedAt: payment.reviewedAt ?? null,
      createdAt: payment.createdAt,
    };
  });
};

const cleanReviewNote = (note) => (
  typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : undefined
);

const loadPendingClaim = async (paymentId, session) => {
  const payment = await SubscriptionPayment.findById(paymentId).session(session);
  if (!payment) throw new NotFoundError('Subscription payment was not found.', 'SUBSCRIPTION_PAYMENT_NOT_FOUND');
  if (payment.claimStatus !== 'pending') {
    throw new ConflictError('This claim has already been reviewed.', 'CLAIM_NOT_PENDING');
  }
  return payment;
};

/**
 * Approve a pending claim: the review fields and the payment completion
 * commit in ONE transaction, and completion reuses
 * `completeSubscriptionPayment` — the exact code path a verified gateway
 * payment takes — so the extension rule (stack from the later of now /
 * current period end, by whole Dhaka calendar months) cannot drift.
 */
export const approveClaim = async ({ paymentId, adminId, note, now = new Date() } = {}) => {
  const id = requireObjectId(paymentId, 'payment id');
  const admin = requireObjectId(adminId, 'admin id');
  const cleanNote = cleanReviewNote(note);
  await inTransaction(async (session) => {
    const payment = await loadPendingClaim(id, session);
    payment.claimStatus = 'approved';
    payment.reviewedAt = now;
    payment.reviewedBy = admin;
    if (cleanNote) payment.reviewNote = cleanNote;
    await payment.save({ session });
    await completeSubscriptionPayment({ transactionId: payment.transactionId, session, now });
  });
  const payment = await SubscriptionPayment.findById(id).lean();
  const subscription = await getSubscription({ businessId: payment.businessId, now });
  return { payment: toPaymentDto(payment), subscription };
};

/** The immediate-cancel mutation shared by direct admin cancels and
 * approved cancellation requests: stored `cancelled`, period ends now. */
const applyImmediateCancel = (subscription, now) => {
  subscription.status = 'cancelled';
  subscription.currentPeriodEnd = now;
  subscription.cancelledAt = now;
};

const requireBusinessRow = async (businessId) => {
  const id = requireObjectId(businessId, 'business id');
  const business = await Business.findById(id).select('_id').lean();
  if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
  return id;
};

/**
 * Super-admin cancels a dealer's subscription IMMEDIATELY: the row is
 * stored `cancelled` and the current period ends now. History is
 * untouched — the subscription row and every payment stay — and the
 * usual manual extend revives the dealer afterwards (a completed
 * payment flips the row back to `active`). Cancelling an
 * already-cancelled subscription is a no-op success that keeps the
 * original `cancelledAt`.
 */
export const adminCancelDealerSubscription = async ({ businessId, adminId, now = new Date() } = {}) => {
  const id = await requireBusinessRow(businessId);
  requireObjectId(adminId, 'admin id');
  const subscription = await ensureSubscription(id, { now });
  if (subscription.status !== 'cancelled') {
    applyImmediateCancel(subscription, now);
    await subscription.save();
  }
  return { subscription: toSubscriptionDto(subscription, now) };
};

const requirePendingCancelRequest = async (businessId, now) => {
  const id = await requireBusinessRow(businessId);
  const subscription = await ensureSubscription(id, { now });
  if (subscription.cancelRequest?.status !== 'pending') {
    throw new ConflictError(
      'No cancellation request is pending for this dealer.',
      'NO_PENDING_CANCEL_REQUEST',
    );
  }
  return subscription;
};

/**
 * Approve a dealer's pending cancellation request: the SAME immediate
 * cancel as a direct admin cancel, and the request is marked
 * 'approved' (reason + requested time stay on the row as the record
 * of why). 409 when no request is pending.
 */
export const approveDealerCancelRequest = async ({ businessId, adminId, now = new Date() } = {}) => {
  requireObjectId(adminId, 'admin id');
  const subscription = await requirePendingCancelRequest(businessId, now);
  applyImmediateCancel(subscription, now);
  subscription.cancelRequest.status = 'approved';
  await subscription.save();
  return { subscription: toSubscriptionDto(subscription, now) };
};

/**
 * Dismiss a dealer's pending cancellation request: the request is
 * cleared back to 'none' and the subscription is NOT cancelled.
 * 409 when no request is pending.
 */
export const dismissDealerCancelRequest = async ({ businessId, adminId, now = new Date() } = {}) => {
  requireObjectId(adminId, 'admin id');
  const subscription = await requirePendingCancelRequest(businessId, now);
  subscription.cancelRequest = { status: 'none', reason: undefined, requestedAt: undefined };
  await subscription.save();
  return { subscription: toSubscriptionDto(subscription, now) };
};

// ---------- dealer delete / restore / permanent erase ----------

const dealerStateDto = (business) => ({
  businessId: String(business._id),
  name: business.name,
  status: business.status,
  deletedAt: business.deletedAt ?? null,
});

/** The platform owner's own business is undeletable, full stop. */
const assertNotAdminOwnBusiness = async (businessId, adminId, session) => {
  const query = BusinessMember.exists({ businessId, userId: adminId, role: 'owner' });
  if (session) query.session(session);
  if (await query) {
    throw new ConflictError(
      'You cannot delete your own business.',
      'CANNOT_DELETE_OWN_BUSINESS',
    );
  }
};

/**
 * Retry an operation through Mongo WriteConflict (112), with backoff.
 *
 * A large permanent-erase transaction holds its write on the business
 * row for as long as the erase takes; a concurrent restore/delete
 * guarded update conflicts on that row on EVERY attempt until the
 * erase commits or rolls back. The old immediate 5-attempt loop
 * burned through its retries in milliseconds and leaked the raw 112
 * as a 500. Backoff (~4.5s total) lets a normal erase finish so the
 * guard re-evaluates against committed state (restore then 404s on
 * the erased business, or succeeds after a rollback); an erase still
 * running after the budget surfaces as a clean, retryable 409 —
 * never a raw Mongo error. Exported for unit tests.
 */
const WRITE_CONFLICT_DELAYS_MS = Object.freeze([50, 100, 200, 400, 800, 1000, 1000, 1000]);

export const withWriteConflictRetry = async (operation, {
  code = 'DEALER_UPDATE_CONFLICT',
  message = 'This dealer is being updated or permanently erased. Please try again.',
  delays = WRITE_CONFLICT_DELAYS_MS,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
} = {}) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (error?.code !== 112) throw error; // only WriteConflict is retryable here
      if (attempt >= delays.length) throw new ConflictError(message, code);
      await sleep(delays[attempt]);
    }
  }
};

/** One guarded native update on the business row (see above). */
const guardedBusinessUpdate = async (filter, update, conflict) => withWriteConflictRetry(
  () => Business.collection.findOneAndUpdate(filter, update, { returnDocument: 'after' }),
  conflict,
);

/**
 * SOFT-delete a dealer: the business is stamped `deleted` (+ deletedAt)
 * and disappears from the default admin list and from the dealer's own
 * business picker. Tenant access dies at the tenant-resolution layer
 * (requireTenant answers 403 BUSINESS_DELETED), so the dealer cannot
 * use the app at all — but NO data is removed: every financial record
 * stays in the database, restorable in one step. Idempotent.
 *
 * The stamp is ONE atomic guarded update (never read-then-save), so a
 * concurrent restore/permanent-erase cannot interleave with a stale
 * in-memory copy: whichever guarded write lands first wins, the other
 * re-reads the committed state.
 */
export const adminDeleteDealer = async ({ businessId, adminId, now = new Date() } = {}) => {
  const id = requireObjectId(businessId, 'business id');
  const admin = requireObjectId(adminId, 'admin id');
  await assertNotAdminOwnBusiness(id, admin);
  const updated = await guardedBusinessUpdate(
    { _id: id, status: { $ne: 'deleted' } },
    { $set: { status: 'deleted', deletedAt: now, updatedAt: now } },
  );
  if (updated) return { business: dealerStateDto(updated) };
  const business = await Business.findById(id).lean();
  if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
  return { business: dealerStateDto(business) }; // already deleted: idempotent
};

/**
 * Restore a soft-deleted dealer: status back to `active`, stamp
 * cleared, access works again. Restoring a business that is not
 * deleted is a no-op success.
 *
 * Atomic and claim-aware: the guarded update refuses a business a
 * permanent erase has claimed (`permanentDeleteClaimedAt`, written
 * inside the erase transaction — see below), so restore can never
 * resurrect a dealer mid-erase. If the erase commits first the
 * business is simply gone (404); if restore lands first the erase's
 * claim no longer matches `status: 'deleted'` and it 409s.
 */
export const adminRestoreDealer = async ({ businessId, adminId, now = new Date() } = {}) => {
  const id = requireObjectId(businessId, 'business id');
  requireObjectId(adminId, 'admin id');
  const updated = await guardedBusinessUpdate(
    { _id: id, status: 'deleted', permanentDeleteClaimedAt: { $exists: false } },
    { $set: { status: 'active', updatedAt: now }, $unset: { deletedAt: '' } },
    // Same clean 409 as the visible-claim path below when a large
    // erase outlasts the WriteConflict retry budget.
    {
      code: 'DEALER_ERASE_IN_PROGRESS',
      message: 'This dealer is being permanently erased and cannot be restored.',
    },
  );
  if (updated) return { business: dealerStateDto(updated) };
  const business = await Business.collection.findOne({ _id: id });
  if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
  if (business.status === 'deleted') {
    throw new ConflictError(
      'This dealer is being permanently erased and cannot be restored.',
      'DEALER_ERASE_IN_PROGRESS',
    );
  }
  return { business: dealerStateDto(business) }; // not deleted: no-op success
};

/**
 * Every tenant collection, enumerated from the models: a permanent
 * erase removes each document carrying the businessId. Shared catalog
 * rows (Brand/CylinderSize with `businessId: null`) are never matched.
 * Business (the tenant row itself) and User (global identity, handled
 * separately below) are the only models without a `businessId`.
 * Exported so tests can assert this list still covers every model
 * that carries a `businessId` — a new tenant model must be added here.
 */
export const TENANT_MODELS = Object.freeze([
  Brand, BusinessMember, Counter, Customer, CylinderSize, DeliveryTrip,
  Expense, ExpenseCategory, Notification, Payment, Product, Purchase,
  RefillBatch, RefillIssueResolution, RefillRate, RefillReceipt,
  RefillReplacementReceipt, Sale, Stock, StockMovement, Subscription,
  SubscriptionPayment, Supplier, SupplierPayment, Warehouse,
]);

/**
 * Every Better Auth `verification` row belonging to one erased user.
 *
 * Verified against the installed better-auth: a password reset writes
 * `{ identifier: 'reset-password:<token>', value: user.id }`
 * (api/routes/password.mjs) and a delete-account verification writes
 * `{ identifier: 'delete-account-<token>', value: user.id }`
 * (api/routes/update-user.mjs) — the token is in the identifier and
 * the OWNER is in `value` (the user id as a string). The old purge
 * matched `identifier: <email>` only, so it deleted none of these and
 * left live reset tokens behind for erased users. Both value shapes
 * are matched (string as written, ObjectId belt-and-braces, mirroring
 * the session/account purge), the identifier prefix is required so an
 * unrelated row that merely carries the same value is never touched,
 * and the legacy email-keyed shape stays covered. Exported for tests.
 */
export const verificationPurgeFilter = ({ userId, email } = {}) => {
  const valueKeys = [String(userId), userId];
  const clauses = [
    { identifier: { $regex: '^reset-password:' }, value: { $in: valueKeys } },
    { identifier: { $regex: '^delete-account-' }, value: { $in: valueKeys } },
  ];
  if (typeof email === 'string' && email) {
    clauses.push({ identifier: { $in: [email, email.toLowerCase()] } });
  }
  return { $or: clauses };
};

/**
 * PERMANENTLY erase a dealer — only allowed on an ALREADY soft-deleted
 * business (409 otherwise), and never on the platform owner's own
 * business (409).
 *
 * Atomic: the claim, every tenant delete, the orphaned-user purge and
 * the business row itself commit or roll back together in ONE
 * transaction (kernel `inTransaction`, snapshot + majority — requires
 * the replica set the rest of the money/stock writes already require).
 * The first write is the atomic claim — stamping
 * `permanentDeleteClaimedAt` on a still-`deleted`, unclaimed business.
 * Because the claim lives in the same transaction, a rollback leaves
 * no stuck claim, a concurrent restore's guarded update cannot match
 * a claimed business, and a concurrent second erase cannot claim it
 * twice; a restore that committed first makes the claim miss
 * (`status` no longer `deleted`) and the erase 409s untouched.
 *
 * What goes, by existing intent ("permanent erase" = no trace):
 *   - every tenant document in TENANT_MODELS, INCLUDING Subscription,
 *     SubscriptionPayment (billing history), Counter (invoice
 *     sequences) and BusinessMember rows — all carry only this
 *     businessId and are meaningless without the business;
 *   - user accounts that belonged ONLY to this business, with their
 *     Better Auth `session`/`account` rows and any `verification`
 *     rows belonging to them (see `verificationPurgeFilter` — reset
 *     tokens are keyed by token, owned via `value: userId`, NOT by
 *     email). A user with a membership in another
 *     business is a shared global identity and is NEVER deleted (nor
 *     are their sessions); a `super_admin` account is likewise kept
 *     even if this was its only membership — erasing a dealer must
 *     not be able to remove the platform owner.
 *
 * Auth-row key types: the Better Auth Mongo adapter stores reference
 * fields (`session.userId`, `account.userId`) as ObjectId — verified
 * in @better-auth/mongo-adapter's transform, and staff.service.js
 * inserts the same ObjectId shape directly. The previous purge matched
 * `String(userId)` only, so it deleted nothing and orphaned live
 * sessions/credentials. Both shapes are matched here so any legacy
 * string-keyed row is purged too; the credential `accountId` (a
 * string equal to the user id) is matched as a belt-and-braces extra.
 *
 * The purge deliberately uses the native driver: the append-only
 * delete guards on financial models exist to stop application-level
 * deletes, and this platform-level erasure — gated behind a prior
 * soft delete — is the one sanctioned exception. Native writes still
 * join the transaction via `{ session }`.
 */
export const adminPermanentDeleteDealer = async ({ businessId, adminId, now = new Date() } = {}) => {
  const id = requireObjectId(businessId, 'business id');
  const admin = requireObjectId(adminId, 'admin id');

  return inTransaction(async (session) => {
    await assertNotAdminOwnBusiness(id, admin, session);
    // Atomic claim: only a soft-deleted, not-yet-claimed business.
    const claimed = await Business.collection.findOneAndUpdate(
      { _id: id, status: 'deleted', permanentDeleteClaimedAt: { $exists: false } },
      { $set: { permanentDeleteClaimedAt: now, updatedAt: now } },
      { session, returnDocument: 'after' },
    );
    if (!claimed) {
      const business = await Business.collection.findOne({ _id: id }, { session });
      if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
      if (business.status !== 'deleted') {
        throw new ConflictError(
          'Only a soft-deleted dealer can be permanently erased. Delete the dealer first.',
          'BUSINESS_NOT_DELETED',
        );
      }
      throw new ConflictError(
        'This dealer is already being permanently erased.',
        'DEALER_ERASE_IN_PROGRESS',
      );
    }
    // Remember who belonged to this business BEFORE the purge.
    const memberUserIds = await BusinessMember.find({ businessId: id })
      .distinct('userId').session(session);

    let removedDocuments = 0;
    for (const Model of TENANT_MODELS) {
      const result = await Model.collection.deleteMany({ businessId: id }, { session });
      removedDocuments += result.deletedCount ?? 0;
    }

    // Users whose every membership just vanished lose their accounts.
    // Memberships are re-counted AFTER this business's rows are gone,
    // inside the same snapshot, so a shared user is always kept.
    let removedUsers = 0;
    let removedAuthRecords = 0;
    const db = Business.db;
    for (const userId of memberUserIds) {
      const remaining = await BusinessMember.countDocuments({ userId }).session(session);
      if (remaining > 0) continue;
      const user = await User.collection.findOne({ _id: userId }, { session });
      if (!user || user.platformRole === 'super_admin') continue;
      const userIdKeys = [userId, String(userId)]; // ObjectId + legacy string shape
      for (const name of ['session', 'account']) {
        const filter = name === 'account'
          ? { $or: [{ userId: { $in: userIdKeys } }, { providerId: 'credential', accountId: String(userId) }] }
          : { userId: { $in: userIdKeys } };
        const result = await db.collection(name).deleteMany(filter, { session });
        removedAuthRecords += result.deletedCount ?? 0;
      }
      // Verification rows: reset/delete tokens carry the owner in
      // `value`, not the email in `identifier` — purge every shape
      // belonging to this user, with or without an email on file.
      const verification = await db.collection('verification')
        .deleteMany(verificationPurgeFilter({ userId, email: user.email }), { session });
      removedAuthRecords += verification.deletedCount ?? 0;
      const removed = await User.collection.deleteOne({ _id: userId }, { session });
      removedUsers += removed.deletedCount ?? 0;
    }

    await Business.collection.deleteOne({ _id: id }, { session });
    return {
      deleted: true,
      businessId: String(id),
      removedDocuments,
      removedUsers,
      removedAuthRecords,
    };
  });
};

/**
 * Reject a pending claim: the payment fails, the claim records the
 * review, and the subscription is NOT extended.
 */
export const rejectClaim = async ({ paymentId, adminId, note, now = new Date() } = {}) => {
  const id = requireObjectId(paymentId, 'payment id');
  const admin = requireObjectId(adminId, 'admin id');
  const cleanNote = cleanReviewNote(note);
  await inTransaction(async (session) => {
    const payment = await loadPendingClaim(id, session);
    payment.claimStatus = 'rejected';
    payment.status = 'failed';
    payment.reviewedAt = now;
    payment.reviewedBy = admin;
    if (cleanNote) payment.reviewNote = cleanNote;
    await payment.save({ session });
  });
  const payment = await SubscriptionPayment.findById(id).lean();
  return { payment: toPaymentDto(payment) };
};
