import express from 'express';
import { requirePlatformAdmin } from '../auth/middleware.js';
import {
  adminCancelDealerSubscription,
  adminDeleteDealer,
  adminPermanentDeleteDealer,
  adminRestoreDealer,
  approveClaim,
  approveDealerCancelRequest,
  dismissDealerCancelRequest,
  getAdminBusinessDetail,
  getAdminOverview,
  listAdminBusinesses,
  listAdminClaims,
  rejectClaim,
} from '../modules/admin.service.js';
import { getAdminLive } from '../modules/presence.service.js';

/**
 * Platform Admin API (SaaS owner only).
 *
 * Every route sits behind `requirePlatformAdmin`: the Better Auth session
 * is verified AND the database user's platformRole must be 'super_admin'
 * (re-checked per request). A dealer — even a business owner — gets 403;
 * an anonymous caller gets 401. Platform admin is not a tenant role and
 * carries no X-Business-Id: tenant identity never comes from these routes.
 *
 * Mounted at /api/admin alongside the admin subscription router (manual
 * extend), which stays untouched.
 */
const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

export const createAdminRouter = (auth) => {
  const router = express.Router();
  const admin = requirePlatformAdmin(auth);

  // Platform-wide counts + the newest businesses.
  router.get('/overview', admin, async (req, res, next) => {
    try {
      const overview = await getAdminOverview({});
      return res.json(overview);
    } catch (error) { return next(error); }
  });

  // Live presence: online now, active today, privacy-safe activity feed.
  router.get('/live', admin, async (req, res, next) => {
    try {
      return res.json(await getAdminLive({}));
    } catch (error) { return next(error); }
  });

  // All businesses with owner + live subscription (search + status
  // filter). Soft-deleted dealers are hidden unless ?deleted=only.
  router.get('/businesses', admin, async (req, res, next) => {
    try {
      const businesses = await listAdminBusinesses({
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        deleted: typeof req.query.deleted === 'string' ? req.query.deleted : undefined,
        kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
      });
      return res.json({ businesses });
    } catch (error) { return next(error); }
  });

  // One business: profile + owner + subscription + full payment history.
  router.get('/businesses/:id', admin, async (req, res, next) => {
    try {
      const detail = await getAdminBusinessDetail({ businessId: req.params.id });
      return res.json(detail);
    } catch (error) { return next(error); }
  });

  // Cancel a dealer's subscription immediately (ends access now;
  //  history kept; a manual extend can revive it afterwards).
  router.post('/dealers/:businessId/subscription/cancel', admin, async (req, res, next) => {
    try {
      const result = await adminCancelDealerSubscription({
        businessId: req.params.businessId,
        adminId: req.auth.userId,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Approve a dealer's pending cancellation request: the same
  // immediate cancel as above, with the request marked approved.
  router.post('/dealers/:businessId/subscription/cancel-request/approve', admin, async (req, res, next) => {
    try {
      const result = await approveDealerCancelRequest({
        businessId: req.params.businessId,
        adminId: req.auth.userId,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Dismiss a dealer's pending cancellation request without cancelling.
  router.post('/dealers/:businessId/subscription/cancel-request/dismiss', admin, async (req, res, next) => {
    try {
      const result = await dismissDealerCancelRequest({
        businessId: req.params.businessId,
        adminId: req.auth.userId,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Soft-delete a dealer: access dies at once, data is kept and the
  // dealer can be restored from the Deleted list.
  router.post('/dealers/:businessId/delete', admin, async (req, res, next) => {
    try {
      const result = await adminDeleteDealer({
        businessId: req.params.businessId,
        adminId: req.auth.userId,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Restore a soft-deleted dealer.
  router.post('/dealers/:businessId/restore', admin, async (req, res, next) => {
    try {
      const result = await adminRestoreDealer({
        businessId: req.params.businessId,
        adminId: req.auth.userId,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Permanently erase a dealer — only an already soft-deleted one.
  router.delete('/dealers/:businessId/permanent', admin, async (req, res, next) => {
    try {
      const result = await adminPermanentDeleteDealer({
        businessId: req.params.businessId,
        adminId: req.auth.userId,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Manual-payment claims inbox (default: every claim, newest first).
  router.get('/claims', admin, async (req, res, next) => {
    try {
      const claims = await listAdminClaims({
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
      });
      return res.json({ claims });
    } catch (error) { return next(error); }
  });

  // Approve a pending claim: completes the payment + extends the plan.
  router.post('/claims/:paymentId/approve', admin, async (req, res, next) => {
    try {
      const result = await approveClaim({
        paymentId: req.params.paymentId,
        adminId: req.auth.userId,
        note: bodyOf(req).note,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Reject a pending claim: payment fails, subscription untouched.
  router.post('/claims/:paymentId/reject', admin, async (req, res, next) => {
    try {
      const result = await rejectClaim({
        paymentId: req.params.paymentId,
        adminId: req.auth.userId,
        note: bodyOf(req).note,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  return router;
};
