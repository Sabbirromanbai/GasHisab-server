import express from 'express';
import { withTenant } from '../auth/middleware.js';
import { NotFoundError } from '../errors.js';
import { listNotifications, markAllNotificationsRead, markNotificationRead, runAutomationsForBusiness } from '../modules/automation.service.js';

/**
 * Tenant-secure Automation Center API (/api/automation).
 * `businessId` comes only from verified tenant middleware; never body/query.
 * Owner/admin only — staff (salesmen) have no automation access.
 * Marking read is a write to the caller's own business only
 * (enforced by the tenant-scoped update).
 */
const pageNum = (v, d) => { const n = Number(v); return Number.isSafeInteger(n) && n >= 1 ? n : d; };

export const createAutomationRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true }); // owner/admin only — staff have no access to this module

  // Notification bell: newest first + unread count.
  router.get('/notifications', ...tenant, async (req, res, next) => {
    try {
      const result = await listNotifications({
        businessId: req.auth.businessId,
        page: pageNum(req.query.page, 1),
        limit: pageNum(req.query.limit, 50),
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Opening the bell / alerts page = checked: clear the badge.
  router.patch('/notifications/read-all', ...tenant, async (req, res, next) => {
    try {
      return res.json(await markAllNotificationsRead({ businessId: req.auth.businessId }));
    } catch (error) { return next(error); }
  });

  router.patch('/notifications/:id/read', ...tenant, async (req, res, next) => {
    try {
      const notification = await markNotificationRead({
        businessId: req.auth.businessId,
        notificationId: req.params.id,
      });
      if (!notification) throw new NotFoundError('Notification not found.', 'NOTIFICATION_NOT_FOUND');
      return res.json({ notification });
    } catch (error) { return next(error); }
  });

  // Run all rules right now — for the CALLER's business only.
  router.post('/run-now', ...tenant, async (req, res, next) => {
    try {
      const counts = await runAutomationsForBusiness(req.auth.businessId);
      return res.json({ counts });
    } catch (error) { return next(error); }
  });

  return router;
};
