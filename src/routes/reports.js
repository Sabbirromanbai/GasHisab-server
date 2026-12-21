import express from 'express';
import { withTenant } from '../auth/middleware.js';
import { getDashboard, getMonthlyReport, getReport } from '../modules/report.service.js';

/**
 * Tenant-secure Dashboard & Reports API (/api/reports). READ-ONLY.
 * `businessId` from verified tenant middleware only; never from query/body.
 * Owner/admin only — reports show profit/money, staff never see them.
 */
const pageNum = (v, d) => { const n = Number(v); return Number.isSafeInteger(n) && n >= 1 ? n : d; };
const dateParam = (v) => (typeof v === 'string' && v.trim() ? v : undefined);

export const createReportRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true }); // owner/admin only — staff have no access to this module

  router.get('/dashboard', ...tenant, async (req, res, next) => {
    try {
      return res.json({ dashboard: await getDashboard({ businessId: req.auth.businessId }) });
    } catch (error) { return next(error); }
  });

  // GET /api/reports/monthly?month=YYYY-MM — পুরো মাসের complete hisab
  // (cylinder/brand/daily/due aday/khoroch/profit). Before /:type.
  router.get('/monthly', ...tenant, async (req, res, next) => {
    try {
      const monthly = await getMonthlyReport({
        businessId: req.auth.businessId,
        month: typeof req.query.month === 'string' ? req.query.month : undefined,
      });
      return res.json({ monthly });
    } catch (error) { return next(error); }
  });

  router.get('/:type', ...tenant, async (req, res, next) => {
    try {
      const result = await getReport({
        businessId: req.auth.businessId,
        type: req.params.type,
        from: dateParam(req.query.from),
        to: dateParam(req.query.to),
        page: pageNum(req.query.page, 1),
        limit: pageNum(req.query.limit, 50),
      });
      return res.json({ report: result });
    } catch (error) { return next(error); }
  });

  return router;
};
