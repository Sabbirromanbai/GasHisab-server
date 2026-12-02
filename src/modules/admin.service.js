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
import Expense from './expense.model.js';
import ExpenseCategory from './expense-category.model.js';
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
  const [
    totalBusinesses,
    totalUsers,
    trialsActive,
    paidActive,
    expired,
    paymentsAgg,
    signupsLast30Days,
    recent,
  ] = await Promise.all([
    Business.countDocuments({ status: { $ne: 'deleted' } }),
    User.countDocuments({}),
    Subscription.countDocuments({ status: 'trial', currentPeriodEnd: { $gt: now } }),
    Subscription.countDocuments({ status: 'active', currentPeriodEnd: { $gt: now } }),
    Subscription.countDocuments({ currentPeriodEnd: { $lte: now } }),
    SubscriptionPayment.aggregate([
      { $match: { status: 'completed', completedAt: { $gte: monthStart, $lt: nextMonthStart } } },
      { $group: { _id: null, total: { $sum: '$amountPoisha' } } },
    ]),
    User.countDocuments({ createdAt: { $gte: since30Days } }),
    Business.find({ status: { $ne: 'deleted' } }).sort({ createdAt: -1 }).limit(10).lean(),
  ]);

  const recentIds = recent.map((business) => business._id);
  const [owners, subscriptions] = await Promise.all([ownersFor(recentIds), subscriptionsFor(recentIds)]);
  const recentBusinesses = recent.map((business) => {
    const dto = subscriptionDtoFor(business, subscriptions.get(String(business._id)), now);
    const owner = owners.get(String(business._id));
    return {
      businessId: String(business._id),
      name: business.name,
      ownerName: owner?.name ?? null,
      ownerEmail: owner?.email ?? null,
      createdAt: business.createdAt,
      subscriptionStatus: dto.status,
      currentPeriodEnd: dto.currentPeriodEnd,
    };
  });

  return {
    stats: {
      totalBusinesses,
      totalUsers,
      trialsActive,
      paidActive,
      expired,
      paymentsThisMonthPoisha: paymentsAgg[0]?.total ?? 0,
      signupsLast30Days,
    },
    recentBusinesses,
  };
};

// ---------- businesses ----------

export const listAdminBusinesses = async ({ q, status, deleted, now = new Date() } = {}) => {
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
  return {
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
const assertNotAdminOwnBusiness = async (businessId, adminId) => {
  const own = await BusinessMember.exists({ businessId, userId: adminId, role: 'owner' });
  if (own) {
    throw new ConflictError(
      'You cannot delete your own business.',
      'CANNOT_DELETE_OWN_BUSINESS',
    );
  }
};

/**
 * SOFT-delete a dealer: the business is stamped `deleted` (+ deletedAt)
 * and disappears from the default admin list and from the dealer's own
 * business picker. Tenant access dies at the tenant-resolution layer
 * (requireTenant answers 403 BUSINESS_DELETED), so the dealer cannot
 * use the app at all — but NO data is removed: every financial record
 * stays in the database, restorable in one step. Idempotent.
 */
export const adminDeleteDealer = async ({ businessId, adminId, now = new Date() } = {}) => {
  const id = requireObjectId(businessId, 'business id');
  const admin = requireObjectId(adminId, 'admin id');
  const business = await Business.findById(id);
  if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
  await assertNotAdminOwnBusiness(id, admin);
  if (business.status !== 'deleted') {
    business.status = 'deleted';
    business.deletedAt = now;
    await business.save();
  }
  return { business: dealerStateDto(business) };
};

/**
 * Restore a soft-deleted dealer: status back to `active`, stamp
 * cleared, access works again. Restoring a business that is not
 * deleted is a no-op success.
 */
export const adminRestoreDealer = async ({ businessId, adminId, now = new Date() } = {}) => {
  const id = requireObjectId(businessId, 'business id');
  requireObjectId(adminId, 'admin id');
  const business = await Business.findById(id);
  if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
  if (business.status === 'deleted') {
    business.status = 'active';
    business.deletedAt = undefined;
    await business.save();
  }
  return { business: dealerStateDto(business) };
};

/**
 * Every tenant collection, enumerated from the models: a permanent
 * erase removes each document carrying the businessId. Shared catalog
 * rows (businessId null) are never matched.
 */
const TENANT_MODELS = Object.freeze([
  Brand, BusinessMember, Counter, Customer, CylinderSize, Expense,
  ExpenseCategory, Payment, Product, Purchase, RefillBatch,
  RefillIssueResolution, RefillRate, RefillReceipt,
  RefillReplacementReceipt, Sale, Stock, StockMovement, Subscription,
  SubscriptionPayment, Supplier, SupplierPayment, Warehouse,
]);

/**
 * PERMANENTLY erase a dealer — only allowed on an ALREADY soft-deleted
 * business (409 otherwise), and never on the platform owner's own
 * business (409). Removes the business document, every tenant document
 * across all collections, and the user accounts that belonged ONLY to
 * this business (a user with memberships elsewhere keeps their
 * account; their Better Auth sessions/accounts go with a removed
 * account). The purge deliberately uses the native driver: the
 * append-only delete guards on financial models exist to stop
 * application-level deletes, and this platform-level erasure — gated
 * behind a prior soft delete — is the one sanctioned exception.
 */
export const adminPermanentDeleteDealer = async ({ businessId, adminId } = {}) => {
  const id = requireObjectId(businessId, 'business id');
  const admin = requireObjectId(adminId, 'admin id');
  const business = await Business.findById(id).select('_id status').lean();
  if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
  await assertNotAdminOwnBusiness(id, admin);
  if (business.status !== 'deleted') {
    throw new ConflictError(
      'Only a soft-deleted dealer can be permanently erased. Delete the dealer first.',
      'BUSINESS_NOT_DELETED',
    );
  }

  // Remember who belonged to this business BEFORE the purge.
  const memberUserIds = await BusinessMember.find({ businessId: id }).distinct('userId');

  let removedDocuments = 0;
  for (const Model of TENANT_MODELS) {
    const result = await Model.collection.deleteMany({ businessId: id });
    removedDocuments += result.deletedCount ?? 0;
  }

  // Users whose every membership just vanished lose their accounts.
  let removedUsers = 0;
  for (const userId of memberUserIds) {
    const remaining = await BusinessMember.countDocuments({ userId });
    if (remaining > 0) continue;
    const removed = await User.collection.deleteOne({ _id: userId });
    if (removed.deletedCount) {
      removedUsers += 1;
      // Better Auth session/account rows keyed by the user id string.
      for (const name of ['session', 'account']) {
        await Business.db.collection(name).deleteMany({ userId: String(userId) }).catch(() => {});
      }
    }
  }

  await Business.collection.deleteOne({ _id: id });
  return { deleted: true, businessId: String(id), removedDocuments, removedUsers };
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
