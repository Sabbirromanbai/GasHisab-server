import express from 'express';
import { blockDemo, requirePlatformAdmin, withTenant } from '../auth/middleware.js';
import { requireObjectId } from '../kernel/index.js';
import {
  adminExtendSubscription,
  createPaymentClaim,
  getSubscription,
  handleUddoktaPayWebhook,
  listSubscriptionPayments,
  requestSubscriptionCancellation,
  startCheckout,
  withdrawSubscriptionCancellation,
} from '../modules/subscription.service.js';

/**
 * Subscription & Billing API.
 *
 * Tenant routes (/api/subscription) use the standard guard chain:
 * `businessId` comes from the verified X-Business-Id tenant context and
 * `actorId` from the session — never from the body. Checkout is an
 * owner/admin write (it spends the business's money). Status read is
 * open to every active member (staff lock banner); payment history
 * is owner/admin only.
 *
 * The webhook (/api/subscription/webhook) is PUBLIC by design: it is the
 * gateway's server-to-server IPN endpoint. It carries no session and no
 * tenant header; safety comes from re-verifying every call through the
 * gateway's verify-payment API before any money state changes (see
 * subscription.service `handleUddoktaPayWebhook`).
 *
 * Admin routes (/api/admin/...) are platform-level: `requirePlatformAdmin`
 * (platformRole 'super_admin', re-checked against the database per
 * request). A business owner who is not a super-admin gets 403.
 */
const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

export const createSubscriptionRouter = (auth, { gateway, checkoutUrls } = {}) => {
  const router = express.Router();
  const tenant = withTenant(auth);
  const tenantWrite = withTenant(auth, ['owner', 'admin']);

  // Current subscription with live (lazily-expired) status.
  router.get('/', ...tenant, async (req, res, next) => {
    try {
      const subscription = await getSubscription({ businessId: req.auth.businessId });
      return res.json({ subscription });
    } catch (error) { return next(error); }
  });

  // The tenant's own payment history (newest first).
  router.get('/payments', ...tenantWrite, async (req, res, next) => {
    try {
      const payments = await listSubscriptionPayments({ businessId: req.auth.businessId });
      return res.json({ payments });
    } catch (error) { return next(error); }
  });

  // Start a hosted checkout. Amount is priced server-side from the plan
  // config; the client's `months` only selects the duration.
  router.post('/checkout', ...tenantWrite, blockDemo, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const result = await startCheckout({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        months: body.months,
        gateway,
        checkoutUrls,
      });
      return res.status(201).json(result);
    } catch (error) { return next(error); }
  });

  // Ask the platform admin to cancel this subscription (owner/admin
  // write). A dealer can NEVER cancel directly: this only records a
  // pending request; the subscription itself is untouched until a
  // super-admin approves the request under /api/admin.
  router.post('/cancel-request', ...tenantWrite, blockDemo, async (req, res, next) => {
    try {
      const subscription = await requestSubscriptionCancellation({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        reason: bodyOf(req).reason,
      });
      return res.json({ subscription });
    } catch (error) { return next(error); }
  });

  // Withdraw a pending cancellation request (owner/admin write).
  router.post('/cancel-request/withdraw', ...tenantWrite, blockDemo, async (req, res, next) => {
    try {
      const subscription = await withdrawSubscriptionCancellation({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
      });
      return res.json({ subscription });
    } catch (error) { return next(error); }
  });

  // Submit a manual wallet payment claim (dealer paid the owner's
  // bKash/Nagad/Rocket number directly). Owner/admin write; the amount is
  // priced server-side and nothing extends until a super-admin approves
  // the claim under /api/admin/claims.
  router.post('/claims', ...tenantWrite, blockDemo, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const result = await createPaymentClaim({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        months: body.months,
        method: body.method,
        payerName: body.payerName,
        trxId: body.trxId,
        senderNumber: body.senderNumber,
      });
      return res.status(201).json(result);
    } catch (error) { return next(error); }
  });

  // PUBLIC gateway IPN. No auth, no tenant context — verification happens
  // inside the service via the gateway's verify-payment API.
  router.post('/webhook', async (req, res, next) => {
    try {
      const result = await handleUddoktaPayWebhook({ payload: bodyOf(req), gateway });
      return res.json({ success: true, ...result });
    } catch (error) { return next(error); }
  });

  return router;
};

export const createAdminSubscriptionRouter = (auth) => {
  const router = express.Router();

  // Manual extension for offline payments (super-admin only). Records a
  // completed `manual` payment row as the audit trail.
  router.post('/subscriptions/:businessId/extend', requirePlatformAdmin(auth), async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const result = await adminExtendSubscription({
        businessId: requireObjectId(req.params.businessId, 'business id'),
        months: body.months,
        note: body.note,
        adminId: req.auth.userId,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  return router;
};
