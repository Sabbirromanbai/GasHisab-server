import express from 'express';
import { blockDemo, requireAuthentication, withTenant } from '../auth/middleware.js';
import {
  createBusiness,
  listBusinessesForUser,
  removeBusinessMember,
  updateBusinessMember,
  updateBusinessProfile,
} from '../modules/business.service.js';
import {
  createStaffAccount,
  getMyToday,
  getStaffMonthly,
  listStaff,
  listStaffActivity,
  resetStaffPassword,
} from '../modules/staff.service.js';

/**
 * Express router for /api/businesses.
 *
 * Collection routes only require a verified Better Auth session because they
 * operate on the caller's own membership list. Tenant-scoped routes use
 * `withTenant`, which sets `req.auth.businessId` from a verified header +
 * database membership lookup; body/query values are never trusted.
 */
export const createBusinessRouter = (auth) => {
  const router = express.Router();

  // GET /api/businesses — list active businesses for the authenticated user.
  router.get('/', requireAuthentication(auth), async (req, res, next) => {
    try {
      const businesses = await listBusinessesForUser(req.auth.userId);
      return res.json({ businesses });
    } catch (error) {
      return next(error);
    }
  });

  // POST /api/businesses — create a business and owner membership.
  router.post('/', requireAuthentication(auth), blockDemo, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const { business, trialGranted } = await createBusiness({
        name: body.name,
        slug: body.slug,
        contact: body.contact,
        address: body.address,
        createdBy: req.auth.userId,
      });
      return res.status(201).json({ business, trialGranted });
    } catch (error) {
      // Status/code mapping lives in the central HTTP mapper, never here.
      return next(error);
    }
  });

  // ---- Staff (salesman) accounts ----
  // Owner manages staff; staff themselves only get /staff/me/today.
  // Creating a staff account needs an active subscription (a locked
  // business cannot grow its team); listing/activity/reset stay open
  // like member management, so the owner can always deactivate or
  // reset a staff login even while billing is locked.

  // POST /api/businesses/staff — owner creates a staff login.
  router.post('/staff', ...withTenant(auth, ['owner'], { requireActiveSubscription: true }), blockDemo, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const staff = await createStaffAccount({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        name: body.name,
        email: body.email,
        password: body.password,
        phone: body.phone,
      });
      return res.status(201).json({ staff });
    } catch (error) {
      return next(error);
    }
  });

  // GET /api/businesses/staff — owner: staff list + today's numbers.
  router.get('/staff', ...withTenant(auth, ['owner']), async (req, res, next) => {
    try {
      const staff = await listStaff({ businessId: req.auth.businessId });
      return res.json({ staff });
    } catch (error) {
      return next(error);
    }
  });

  // GET /api/businesses/staff/activity?userId= — owner: recent staff
  // sales + due collections (registered before /staff/:userId routes).
  router.get('/staff/activity', ...withTenant(auth, ['owner']), async (req, res, next) => {
    try {
      const activity = await listStaffActivity({
        businessId: req.auth.businessId,
        userId: typeof req.query.userId === 'string' ? req.query.userId : undefined,
      });
      return res.json({ activity });
    } catch (error) {
      return next(error);
    }
  });

  // GET /api/businesses/staff/me/today — any member: own today numbers
  // (the staff home screen; owners/admins see their own too).
  router.get('/staff/me/today', ...withTenant(auth, [], { requireActiveSubscription: true }), async (req, res, next) => {
    try {
      const today = await getMyToday({ businessId: req.auth.businessId, userId: req.auth.userId });
      return res.json({ today });
    } catch (error) {
      return next(error);
    }
  });

  // GET /api/businesses/staff/:userId/monthly?month=YYYY-MM — owner:
  // one staff member's full-month daily hisab (sales + collections).
  router.get('/staff/:userId/monthly', ...withTenant(auth, ['owner']), async (req, res, next) => {
    try {
      const monthly = await getStaffMonthly({
        businessId: req.auth.businessId,
        userId: req.params.userId,
        month: typeof req.query.month === 'string' ? req.query.month : undefined,
      });
      return res.json({ monthly });
    } catch (error) {
      return next(error);
    }
  });

  // POST /api/businesses/staff/:userId/reset-password — owner sets a
  // new password for a staff member (old sessions are invalidated).
  router.post('/staff/:userId/reset-password', ...withTenant(auth, ['owner']), blockDemo, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await resetStaffPassword({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        userId: req.params.userId,
        password: body.password,
      });
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  // PATCH /api/businesses/:id — owner-only profile update (name, contact,
  // address). The tenant guard derives the business from the verified
  // X-Business-Id header; the path id must name that same business or the
  // service answers BUSINESS_NOT_FOUND. The slug is never editable.
  router.patch('/:id', ...withTenant(auth, ['owner']), blockDemo, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const business = await updateBusinessProfile({
        businessId: req.params.id,
        tenantBusinessId: req.auth.businessId,
        name: body.name,
        contact: body.contact,
        address: body.address,
        settings: body.settings,
        actorId: req.auth.userId,
      });
      return res.json({ business });
    } catch (error) {
      return next(error);
    }
  });

  // PATCH /api/businesses/members/:userId — owner-only role/status change.
  router.patch('/members/:userId', ...withTenant(auth, ['owner']), blockDemo, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const member = await updateBusinessMember({
        businessId: req.auth.businessId,
        userId: req.params.userId,
        role: body.role,
        status: body.status,
        actorId: req.auth.userId,
      });
      return res.json({ member });
    } catch (error) {
      return next(error);
    }
  });

  // DELETE /api/businesses/members/:userId — owner-only membership removal.
  router.delete('/members/:userId', ...withTenant(auth, ['owner']), blockDemo, async (req, res, next) => {
    try {
      const result = await removeBusinessMember({
        businessId: req.auth.businessId,
        userId: req.params.userId,
        actorId: req.auth.userId,
      });
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  return router;
};
