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
import Business from './business.model.js';
import BusinessMember from './business-member.model.js';
import Subscription from './subscription.model.js';
import SubscriptionPayment from './subscription-payment.model.js';
import User from './user.model.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { inTransaction, requireObjectId } from '../kernel/index.js';
import {
  addMonthsDhaka,
  completeSubscriptionPayment,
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
    Business.countDocuments({}),
    User.countDocuments({}),
    Subscription.countDocuments({ status: 'trial', currentPeriodEnd: { $gt: now } }),
    Subscription.countDocuments({ status: 'active', currentPeriodEnd: { $gt: now } }),
    Subscription.countDocuments({ currentPeriodEnd: { $lte: now } }),
    SubscriptionPayment.aggregate([
      { $match: { status: 'completed', completedAt: { $gte: monthStart, $lt: nextMonthStart } } },
      { $group: { _id: null, total: { $sum: '$amountPoisha' } } },
    ]),
    User.countDocuments({ createdAt: { $gte: since30Days } }),
    Business.find({}).sort({ createdAt: -1 }).limit(10).lean(),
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

export const listAdminBusinesses = async ({ q, status, now = new Date() } = {}) => {
  if (status !== undefined && !['trial', 'active', 'expired'].includes(status)) {
    throw new ValidationError('Status filter must be one of: trial, active, expired.', 'INVALID_SUBSCRIPTION_STATUS');
  }
  const filter = {};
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
