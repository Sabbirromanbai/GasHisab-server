import express from 'express';
import { requirePlatformAdmin } from '../auth/middleware.js';
import {
  approveClaim,
  getAdminBusinessDetail,
  getAdminOverview,
  listAdminBusinesses,
  listAdminClaims,
  rejectClaim,
} from '../modules/admin.service.js';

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

  // All businesses with owner + live subscription (search + status filter).
  router.get('/businesses', admin, async (req, res, next) => {
    try {
      const businesses = await listAdminBusinesses({
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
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
