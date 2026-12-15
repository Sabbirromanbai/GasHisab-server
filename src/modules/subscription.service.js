/**
 * Subscription & Billing (platform SaaS layer, orthogonal to tenant data).
 *
 * Pricing lives in subscription-plans.js (single plan, server-side truth):
 * ৳499/month, 6 months ৳2,695, 12 months ৳4,790 — and the FIRST MONTH IS
 * FREE once per USER (owner policy): a user's first business creates its
 * Subscription in the SAME transaction, status `trial`, one calendar
 * month (Asia/Dhaka); later businesses by the same user start unpaid
 * (`expired`, period already ended) until a payment activates them.
 *
 * Money rules mirror the rest of the backend: integer poisha only,
 * append-only payment rows, tenant context from verified auth (never the
 * body), typed errors. Gateway money movement goes through the injectable
 * UddoktaPay client; a payment is completed ONLY after the gateway's
 * verify-payment API confirms it server-side — the IPN body is a hint,
 * never proof.
 *
 * NOTE (known gap): expiry is computed and reported, but tenant routes are
 * NOT yet gated on subscription status — an expired business can still use
 * the API until a billing gate is added deliberately.
 */
import { randomBytes } from 'node:crypto';
import Business from './business.model.js';
import BusinessMember from './business-member.model.js';
import Subscription from './subscription.model.js';
import SubscriptionPayment from './subscription-payment.model.js';
import User from './user.model.js';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { fromTaka, inTransaction, requireObjectId } from '../kernel/index.js';
import { getSubscriptionPlan, priceForMonths } from './subscription-plans.js';

export { SUBSCRIPTION_PLANS, MONTHLY_PRICE_POISHA, getSubscriptionPlan } from './subscription-plans.js';

// Asia/Dhaka is a fixed UTC+06:00 offset (no DST), so calendar arithmetic
// can be done exactly by shifting into Dhaka wall-clock time, adding the
// months there, and shifting back.
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const addMonthsDhaka = (date, months) => {
  const shifted = new Date(date.getTime() + DHAKA_OFFSET_MS);
  const targetIndex = shifted.getUTCFullYear() * 12 + shifted.getUTCMonth() + months;
  const targetYear = Math.floor(targetIndex / 12);
  const targetMonth = targetIndex - targetYear * 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(shifted.getUTCDate(), lastDay);
  return new Date(Date.UTC(
    targetYear, targetMonth, day,
    shifted.getUTCHours(), shifted.getMinutes(), shifted.getSeconds(), shifted.getMilliseconds(),
  ) - DHAKA_OFFSET_MS);
};

// ---------- shared guards (mirror expense.service) ----------

const requireTenant = (businessId) => requireObjectId(businessId, 'business id');

const requireActiveBusiness = async (businessId, session) => {
  const business = await Business.findOne({ _id: businessId, status: 'active' })
    .select('_id name createdAt')
    .session(session ?? null)
    .lean();
  if (!business) throw new NotFoundError('Active business was not found.', 'BUSINESS_NOT_FOUND');
  return business;
};

const requireActor = async (actorId, businessId, session) => {
  const id = requireObjectId(actorId, 'actor id');
  const actor = await User.findOne({ _id: id, status: 'active' })
    .select('_id name email')
    .session(session ?? null)
    .lean();
  const membership = await BusinessMember.exists({ businessId, userId: id, status: 'active' }).session(session ?? null);
  if (!actor || !membership) throw new NotFoundError('An active business member was not found.', 'ACTOR_NOT_FOUND');
  return actor;
};

// ---------- subscription lifecycle ----------

/**
 * Create the free-first-month trial for a brand-new business. Called by
 * business.service inside the business-creation transaction (pass the
 * session); also safe to call standalone.
 */
export const createTrialSubscription = async ({ businessId, session, now = new Date() } = {}) => {
  const tenantId = requireTenant(businessId);
  const trialEndsAt = addMonthsDhaka(now, 1);
  const [subscription] = await Subscription.create(
    [{
      businessId: tenantId,
      status: 'trial',
      trialEndsAt,
      currentPeriodStart: now,
      currentPeriodEnd: trialEndsAt,
    }],
    { session, ordered: true },
  );
  return subscription;
};

/**
 * Create the initial subscription for a brand-new business whose owner
 * has ALREADY used their one free trial: status `expired` with the
 * period ending at creation, so module routes stay locked (existing
 * subscription enforcement) while billing/checkout/claims remain open
 * and a completed payment activates it through the normal flow.
 * `trialEndsAt` is stamped at creation for history — no trial was given.
 */
export const createUnpaidSubscription = async ({ businessId, session, now = new Date() } = {}) => {
  const tenantId = requireTenant(businessId);
  const [subscription] = await Subscription.create(
    [{
      businessId: tenantId,
      status: 'expired',
      trialEndsAt: now,
      currentPeriodStart: now,
      currentPeriodEnd: now,
    }],
    { session, ordered: true },
  );
  return subscription;
};

/**
 * Find the business's subscription, creating it when missing. Businesses
 * created before this module existed are backfilled with a trial anchored
 * at the business's own creation time (so a long-standing business reads
 * as an already-finished trial, not a fresh free month).
 */
export const ensureSubscription = async (businessId, { session, now = new Date() } = {}) => {
  const tenantId = requireTenant(businessId);
  const existing = await Subscription.findOne({ businessId: tenantId }).session(session ?? null);
  if (existing) return existing;
  const business = await Business.findOne({ _id: tenantId })
    .select('_id createdAt')
    .session(session ?? null)
    .lean();
  if (!business) throw new NotFoundError('Business was not found.', 'BUSINESS_NOT_FOUND');
  try {
    return await createTrialSubscription({ businessId: tenantId, session, now: business.createdAt ?? now });
  } catch (error) {
    // A concurrent creator won the unique-index race; return their row.
    if (error?.code !== 11000) throw error;
    return Subscription.findOne({ businessId: tenantId }).session(session ?? null);
  }
};

export const effectiveStatus = (subscription, now) => {
  // A stored `cancelled` (admin-applied) is terminal until a payment
  // revives the row.
  if (subscription.status === 'cancelled') return 'cancelled';
  if (now.getTime() >= subscription.currentPeriodEnd.getTime()) return 'expired';
  return subscription.status === 'trial' ? 'trial' : 'active';
};

export const toSubscriptionDto = (subscription, now) => {
  const status = effectiveStatus(subscription, now);
  return {
    status,
    isTrial: status === 'trial',
    trialEndsAt: subscription.trialEndsAt,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    daysLeft: Math.max(0, Math.ceil((subscription.currentPeriodEnd.getTime() - now.getTime()) / DAY_MS)),
    startedAt: subscription.createdAt,
    cancelledAt: subscription.cancelledAt ?? null,
    // The dealer's cancellation request ('none' when there is none);
    // a 'pending' request changes nothing until an admin approves it.
    cancelRequest: {
      status: subscription.cancelRequest?.status ?? 'none',
      reason: subscription.cancelRequest?.reason ?? null,
      requestedAt: subscription.cancelRequest?.requestedAt ?? null,
    },
  };
};

/**
 * Read the tenant's subscription with LIVE status: lazy expiry is computed
 * from the period end and persisted when it has newly lapsed.
 */
export const getSubscription = async ({ businessId, now = new Date() } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId, null);
  const subscription = await ensureSubscription(tenantId, { now });
  const status = effectiveStatus(subscription, now);
  if (status === 'expired' && subscription.status !== 'expired') {
    subscription.status = 'expired';
    await subscription.save();
  }
  return toSubscriptionDto(subscription, now);
};

// ---------- cancellation requests (dealer asks, admin decides) ----------

/**
 * Dealer asks to cancel: records a PENDING cancellation request with
 * an optional reason. A dealer can never cancel directly — the request
 * by itself changes neither the status nor access; only a super-admin
 * approving it (admin.service) cancels the subscription. Re-requesting
 * while one is pending simply refreshes the reason and the timestamp.
 * A subscription that already ended (expired/cancelled) has nothing
 * to request against — typed 409.
 */
export const requestSubscriptionCancellation = async ({
  businessId, actorId, reason, now = new Date(),
} = {}) => {
  const tenantId = requireTenant(businessId);
  const cleanReason = typeof reason === 'string' && reason.trim()
    ? reason.trim().slice(0, 200)
    : undefined;
  await requireActiveBusiness(tenantId, null);
  await requireActor(actorId, tenantId, null);
  const subscription = await ensureSubscription(tenantId, { now });
  const status = effectiveStatus(subscription, now);
  if (status === 'expired' || status === 'cancelled') {
    throw new ConflictError(
      'This subscription has already ended. Renew to keep using GasHisab.',
      'SUBSCRIPTION_ALREADY_ENDED',
    );
  }
  subscription.cancelRequest = { status: 'pending', reason: cleanReason, requestedAt: now };
  await subscription.save();
  return toSubscriptionDto(subscription, now);
};

/**
 * Dealer withdraws a pending cancellation request: back to 'none',
 * reason and timestamp wiped. Withdrawing when nothing is pending is
 * a safe no-op.
 */
export const withdrawSubscriptionCancellation = async ({ businessId, actorId, now = new Date() } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId, null);
  await requireActor(actorId, tenantId, null);
  const subscription = await ensureSubscription(tenantId, { now });
  if (subscription.cancelRequest?.status === 'pending') {
    subscription.cancelRequest = { status: 'none', reason: undefined, requestedAt: undefined };
    await subscription.save();
  }
  return toSubscriptionDto(subscription, now);
};

// ---------- payments ----------

export const toPaymentDto = (payment) => ({
  transactionId: payment.transactionId,
  amountPoisha: payment.amountPoisha,
  months: payment.months,
  status: payment.status,
  method: payment.method,
  gatewayInvoiceId: payment.gatewayInvoiceId,
  gatewayMethod: payment.gatewayMethod,
  note: payment.note,
  // Manual-payment claim fields (null/'none' for gateway + manual rows).
  payerName: payment.payerName ?? null,
  trxId: payment.trxId ?? null,
  senderNumber: payment.senderNumber ?? null,
  claimStatus: payment.claimStatus ?? 'none',
  reviewedAt: payment.reviewedAt ?? null,
  reviewNote: payment.reviewNote ?? null,
  createdAt: payment.createdAt,
  completedAt: payment.completedAt,
});

export const listSubscriptionPayments = async ({ businessId } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId, null);
  const payments = await SubscriptionPayment.find({ businessId: tenantId })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return payments.map(toPaymentDto);
};

const newTransactionId = () => `sub_${randomBytes(18).toString('hex')}`;

/**
 * Start a hosted checkout for 1|6|12 months. The amount ALWAYS comes from
 * the server plan config. Creates the pending payment first, then asks the
 * gateway for a payment URL; a gateway failure marks the attempt failed
 * (history stays truthful) and surfaces as 502.
 */
export const startCheckout = async ({
  businessId, actorId, months, gateway, checkoutUrls, now = new Date(),
} = {}) => {
  const tenantId = requireTenant(businessId);
  const plan = getSubscriptionPlan(months);
  if (!plan) {
    throw new ValidationError('Subscription duration must be 1, 6, or 12 months.', 'INVALID_SUBSCRIPTION_MONTHS');
  }
  if (!gateway || typeof gateway.isConfigured !== 'function' || !gateway.isConfigured()) {
    throw new AppError(503, 'PAYMENT_NOT_CONFIGURED', 'Online payment is not configured. Please pay manually and contact support.');
  }
  const business = await requireActiveBusiness(tenantId, null);
  const actor = await requireActor(actorId, tenantId, null);
  await ensureSubscription(tenantId, { now });

  const transactionId = newTransactionId();
  await SubscriptionPayment.create({
    businessId: tenantId,
    transactionId,
    months: plan.months,
    amountPoisha: plan.amountPoisha,
    status: 'pending',
    method: 'uddoktapay',
    createdBy: actor._id,
  });

  let charge;
  try {
    charge = await gateway.createCharge({
      fullName: actor.name || business.name,
      email: actor.email,
      amountPoisha: plan.amountPoisha,
      metadata: {
        transaction_id: transactionId,
        order_id: transactionId,
        business_id: String(tenantId),
        months: plan.months,
      },
      redirectUrl: checkoutUrls?.redirectUrl,
      cancelUrl: checkoutUrls?.cancelUrl,
      webhookUrl: checkoutUrls?.webhookUrl,
    });
  } catch (error) {
    await SubscriptionPayment.updateOne({ transactionId }, { $set: { status: 'failed' } }).catch(() => {});
    throw error;
  }

  return { paymentUrl: charge.paymentUrl, transactionId, amountPoisha: plan.amountPoisha };
};

/**
 * Complete a pending payment and extend the subscription. Idempotent:
 * completing an already-completed transaction is a no-op that reports
 * `alreadyCompleted: true` and never extends twice. An active caller
 * transaction session may be passed (claim approval joins it, so the
 * claim review and the completion commit or roll back together).
 */
export const completeSubscriptionPayment = async ({
  transactionId, gatewayInvoiceId, gatewayMethod, now = new Date(), session: callerSession,
} = {}) => inTransaction(async (session) => {
  const payment = await SubscriptionPayment.findOne({ transactionId }).session(session);
  if (!payment) throw new NotFoundError('Subscription payment was not found.', 'SUBSCRIPTION_PAYMENT_NOT_FOUND');
  if (payment.status === 'completed') {
    return { payment: toPaymentDto(payment.toObject()), alreadyCompleted: true };
  }
  if (payment.status !== 'pending') {
    return { payment: toPaymentDto(payment.toObject()), alreadyCompleted: false };
  }

  const subscription = await ensureSubscription(payment.businessId, { session, now });
  const stillRunning = subscription.currentPeriodEnd.getTime() > now.getTime();
  const base = stillRunning ? subscription.currentPeriodEnd : now;
  if (!stillRunning) subscription.currentPeriodStart = now;
  subscription.currentPeriodEnd = addMonthsDhaka(base, payment.months);
  subscription.status = 'active';
  // Paying revives the plan: an applied cancellation is undone by the
  // new paid period (this is also how a super-admin's manual extend
  // brings an admin-cancelled dealer back).
  subscription.cancelledAt = undefined;
  await subscription.save({ session });

  payment.status = 'completed';
  payment.completedAt = now;
  if (gatewayInvoiceId) payment.gatewayInvoiceId = gatewayInvoiceId;
  if (gatewayMethod) payment.gatewayMethod = gatewayMethod;
  await payment.save({ session });

  return { payment: toPaymentDto(payment.toObject()), alreadyCompleted: false };
}, { session: callerSession });

const markPaymentFailed = async (transactionId) => {
  await SubscriptionPayment.updateOne(
    { transactionId, status: 'pending' },
    { $set: { status: 'failed' } },
  ).catch(() => {});
};

/**
 * Handle an UddoktaPay IPN/webhook call. The body is NEVER trusted: the
 * payment is re-verified server-side through verify-payment, matched to
 * our own pending record via the metadata transaction id, and the amount
 * is checked against the server-priced record before anything extends.
 */
export const handleUddoktaPayWebhook = async ({ payload, gateway, now = new Date() } = {}) => {
  if (!gateway || typeof gateway.isConfigured !== 'function' || !gateway.isConfigured()) {
    throw new AppError(503, 'PAYMENT_NOT_CONFIGURED', 'Online payment is not configured.');
  }
  const body = payload && typeof payload === 'object' ? payload : {};
  // Doc-verified: UddoktaPay delivers `invoice_id` (redirect + IPN). The
  // brief's `transaction_id` naming is accepted as a fallback carrier.
  const invoiceId = typeof body.invoice_id === 'string' && body.invoice_id.trim()
    ? body.invoice_id.trim()
    : (typeof body.transaction_id === 'string' && body.transaction_id.trim() ? body.transaction_id.trim() : undefined);
  if (!invoiceId) throw new ValidationError('An invoice_id is required.', 'INVOICE_ID_REQUIRED');

  const verified = await gateway.verifyPayment(invoiceId);
  const metadata = verified.metadata ?? {};
  const transactionId = typeof metadata.transaction_id === 'string' && metadata.transaction_id
    ? metadata.transaction_id
    : (typeof metadata.order_id === 'string' && metadata.order_id ? metadata.order_id : undefined);

  let payment = null;
  if (transactionId) payment = await SubscriptionPayment.findOne({ transactionId }).lean();
  if (!payment) payment = await SubscriptionPayment.findOne({ gatewayInvoiceId: invoiceId }).lean();
  if (!payment) throw new NotFoundError('Subscription payment was not found.', 'SUBSCRIPTION_PAYMENT_NOT_FOUND');

  if (verified.status === 'COMPLETED') {
    // Amount guard: the gateway must confirm exactly what we priced.
    let verifiedPoisha = null;
    try { verifiedPoisha = fromTaka(verified.amount); } catch { verifiedPoisha = null; }
    if (verifiedPoisha !== payment.amountPoisha) {
      await markPaymentFailed(payment.transactionId);
      return { received: true, completed: false, reason: 'AMOUNT_MISMATCH' };
    }
    const result = await completeSubscriptionPayment({
      transactionId: payment.transactionId,
      gatewayInvoiceId: verified.invoiceId ?? invoiceId,
      gatewayMethod: verified.paymentMethod,
      now,
    });
    return { received: true, completed: true, alreadyCompleted: result.alreadyCompleted };
  }

  if (verified.status === 'ERROR') {
    await markPaymentFailed(payment.transactionId);
    return { received: true, completed: false, reason: 'PAYMENT_FAILED' };
  }

  // PENDING (or anything unrecognised): leave the record pending.
  return { received: true, completed: false, reason: 'PAYMENT_PENDING' };
};

/**
 * Super-admin manual extension for offline payments (e.g. dealer paid by
 * bKash directly). Records a completed `manual` payment row — the audit
 * trail — and extends by the same rule as a gateway completion.
 */
export const adminExtendSubscription = async ({ businessId, months, note, adminId, now = new Date() } = {}) => {
  const tenantId = requireTenant(businessId);
  const admin = requireObjectId(adminId, 'admin id');
  if (!Number.isSafeInteger(months) || months < 1 || months > 36) {
    throw new ValidationError('Months must be a whole number between 1 and 36.', 'INVALID_SUBSCRIPTION_MONTHS');
  }
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : undefined;
  await requireActiveBusiness(tenantId, null);

  const transactionId = newTransactionId();
  await SubscriptionPayment.create({
    businessId: tenantId,
    transactionId,
    months,
    amountPoisha: priceForMonths(months),
    status: 'pending',
    method: 'manual',
    note: cleanNote,
    createdBy: admin,
  });
  const { payment } = await completeSubscriptionPayment({ transactionId, now });
  const subscription = await getSubscription({ businessId: tenantId, now });
  return { subscription, payment };
};

// ---------- manual payment claims (dealer -> super-admin approval) ----------

export const CLAIM_METHODS = Object.freeze(['bkash', 'nagad', 'rocket']);
const TRX_ID_PATTERN = /^[A-Z0-9]{6,20}$/;
const BD_MOBILE_PATTERN = /^01\d{9}$/;

/**
 * Submit a manual wallet payment claim: the dealer already sent money to
 * the platform owner's bKash/Nagad/Rocket number and now reports the
 * wallet transaction id + the number they sent from. The amount ALWAYS
 * comes from the server plan config for the chosen duration — the client
 * never names a price. The payment stays `pending` with
 * `claimStatus: 'pending'` until a platform super-admin approves it
 * (see admin.service); nothing extends on submission.
 *
 * A wallet TrxID can be claimed exactly once across the whole platform:
 * a friendly pre-check gives the typed 409, and the partial unique index
 * is the atomic backstop for races.
 */
export const createPaymentClaim = async ({
  businessId, actorId, months, method, trxId, senderNumber, payerName, now = new Date(),
} = {}) => {
  const tenantId = requireTenant(businessId);
  const plan = getSubscriptionPlan(months);
  if (!plan) {
    throw new ValidationError('Subscription duration must be 1, 6, or 12 months.', 'INVALID_SUBSCRIPTION_MONTHS');
  }
  if (!CLAIM_METHODS.includes(method)) {
    throw new ValidationError('Payment method must be one of: bkash, nagad, rocket.', 'INVALID_CLAIM_METHOD');
  }
  const cleanTrxId = typeof trxId === 'string' ? trxId.trim().toUpperCase() : '';
  if (!TRX_ID_PATTERN.test(cleanTrxId)) {
    throw new ValidationError('Transaction ID must be 6-20 letters or digits.', 'INVALID_TRX_ID');
  }
  const cleanSenderNumber = typeof senderNumber === 'string' ? senderNumber.trim() : '';
  if (!BD_MOBILE_PATTERN.test(cleanSenderNumber)) {
    throw new ValidationError('Sender number must be a valid mobile number (01XXXXXXXXX).', 'INVALID_SENDER_NUMBER');
  }
  // The payer's name is required: it is the first thing the reviewing
  // admin matches against the wallet's own sender name.
  const cleanPayerName = typeof payerName === 'string' ? payerName.trim() : '';
  if (!cleanPayerName) {
    throw new ValidationError('The name of the person who sent the payment is required.', 'PAYER_NAME_REQUIRED');
  }
  if (cleanPayerName.length > 80) {
    throw new ValidationError('Payer name must be at most 80 characters.', 'INVALID_PAYER_NAME');
  }
  await requireActiveBusiness(tenantId, null);
  const actor = await requireActor(actorId, tenantId, null);
  await ensureSubscription(tenantId, { now });

  const existing = await SubscriptionPayment.findOne({ trxId: cleanTrxId }).select('_id').lean();
  if (existing) {
    throw new ConflictError('This transaction ID has already been submitted.', 'CLAIM_DUPLICATE');
  }
  try {
    const payment = await SubscriptionPayment.create({
      businessId: tenantId,
      transactionId: newTransactionId(),
      months: plan.months,
      amountPoisha: plan.amountPoisha,
      status: 'pending',
      method,
      payerName: cleanPayerName,
      trxId: cleanTrxId,
      senderNumber: cleanSenderNumber,
      claimStatus: 'pending',
      createdBy: actor._id,
    });
    return { payment: toPaymentDto(payment.toObject()) };
  } catch (error) {
    if (error?.code === 11000) {
      throw new ConflictError('This transaction ID has already been submitted.', 'CLAIM_DUPLICATE');
    }
    throw error;
  }
};
