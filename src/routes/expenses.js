import express from 'express';
import { blockDemo, withTenant } from '../auth/middleware.js';
import { normalizeIdempotencyKey, requireObjectId } from '../kernel/index.js';
import {
  createExpense, createExpenseCategory, deactivateExpenseCategory, getExpense,
  listExpenseCategories, listExpenses, voidExpense,
} from '../modules/expense.service.js';

/**
 * Tenant-secure Expense API (/api/expenses, /api/expense-categories).
 * Phase 2 Step 8. `businessId` from verified tenant; `actorId`=req.auth.userId;
 * never body. Owner/admin only (reads too) — staff never see expenses.
 * Expenses are financial
 * records: no DELETE route exists — corrections go through `/:id/void`.
 */
const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const pageNum = (v, d) => { const n = Number(v); return Number.isSafeInteger(n) && n >= 1 ? n : d; };
const queryString = (v) => (typeof v === 'string' && v.trim() ? v : undefined);

export const createExpenseRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true }); // owner/admin only — staff have no access to this module
  const tenantWrite = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true });

  router.get('/', ...tenant, async (req, res, next) => {
    try {
      const result = await listExpenses({
        businessId: req.auth.businessId,
        status: queryString(req.query.status),
        categoryId: queryString(req.query.categoryId),
        month: queryString(req.query.month),
        from: queryString(req.query.from),
        to: queryString(req.query.to),
        page: pageNum(req.query.page, 1),
        limit: pageNum(req.query.limit, 50),
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  router.get('/:id', ...tenant, async (req, res, next) => {
    try { return res.json({ expense: await getExpense(req.params.id, req.auth.businessId) }); } catch (error) { return next(error); }
  });

  // create + post an expense; owner/admin; idempotent; server-generated EXP number
  router.post('/', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const expense = await createExpense({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        categoryId: body.categoryId,
        amountPoisha: body.amountPoisha ?? body.amount,
        expenseDate: body.expenseDate,
        method: body.method,
        note: body.note,
        reference: body.reference,
        idempotencyKey: normalizeIdempotencyKey(body.idempotencyKey),
      });
      return res.status(201).json({ expense });
    } catch (error) { return next(error); }
  });

  // void (the only correction path; record is kept, totals exclude it); owner/admin
  router.post('/:id/void', ...tenantWrite, blockDemo, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const expense = await voidExpense({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        expenseId: requireObjectId(req.params.id, 'expense id'),
        reason: body.reason,
      });
      return res.json({ expense });
    } catch (error) { return next(error); }
  });

  return router;
};

export const createExpenseCategoryRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true }); // owner/admin only — staff have no access to this module
  const tenantWrite = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true });

  // list (seeds the starter defaults on first access)
  router.get('/', ...tenant, async (req, res, next) => {
    try {
      const categories = await listExpenseCategories({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        includeInactive: req.query.includeInactive === 'true',
      });
      return res.json({ categories });
    } catch (error) { return next(error); }
  });

  // dealer-defined category; owner/admin
  router.post('/', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const category = await createExpenseCategory({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        name: body.name,
      });
      return res.status(201).json({ category });
    } catch (error) { return next(error); }
  });

  // deactivate (no destructive delete); owner/admin
  router.post('/:id/deactivate', ...tenantWrite, blockDemo, async (req, res, next) => {
    try {
      const category = await deactivateExpenseCategory({
        businessId: req.auth.businessId,
        actorId: req.auth.userId,
        categoryId: requireObjectId(req.params.id, 'expense category id'),
      });
      return res.json({ category });
    } catch (error) { return next(error); }
  });

  return router;
};
