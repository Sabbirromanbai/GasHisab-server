import express from 'express';
import { blockDemo, withTenant } from '../auth/middleware.js';
import { requireObjectId } from '../kernel/index.js';
import { createCustomer, deactivateCustomer, getCustomer, getCustomerCustody, getCustomerDue, getCustomerDueBatch, getCustomerPayments, getCustomerSales, listBottlesOut, listCustomers, reconcileCustomerDue, recordOpeningDuePayment, updateCustomer } from '../modules/customer.service.js';

/**
 * Tenant-secure Customer Management Foundation API (/api/customers).
 * `businessId` from verified tenant; `actor`=req.auth.userId; never body.
 * Staff may add customers + collect opening due; edit/deactivate is
 * owner/admin. Member reads. NOT destructive delete.
 */
const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const pageNum = (v, d) => { const n = Number(v); return Number.isSafeInteger(n) && n >= 1 ? n : d; };

export const createCustomerRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, [], { requireActiveSubscription: true }); // reads: any active member
  const tenantWrite = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true }); // edit/deactivate/reconciliation: owner/admin
  // Staff may add a customer and collect opening due at the counter.
  const staffWrite = withTenant(auth, ['owner', 'admin', 'staff'], { requireActiveSubscription: true });

  router.get('/', ...tenant, async (req, res, next) => {
    try {
      const result = await listCustomers({
        businessId: req.auth.businessId,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        page: pageNum(req.query.page, 1), limit: pageNum(req.query.limit, 50),
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Bottles-out list (cylinder custody) — registered before '/:id' so the
  // literal path is never captured as a customer id.
  router.get('/custody/bottles-out', ...tenant, async (req, res, next) => {
    try { return res.json(await listBottlesOut({ businessId: req.auth.businessId })); } catch (error) { return next(error); }
  });

  // Batch due for a page of customers — registered before '/:id' so the
  // literal path is never captured as a customer id.
  // GET /api/customers/due/batch?ids=id1,id2,… (max 200 ids)
  // -> { dues: [CustomerDue…] } in input order; each entry is exactly the
  // GET /:id/due payload. Foreign/nonexistent ids are omitted (tenant
  // isolation); malformed ids or >200 ids are a 400.
  router.get('/due/batch', ...tenant, async (req, res, next) => {
    try { return res.json(await getCustomerDueBatch({ businessId: req.auth.businessId, ids: req.query.ids })); } catch (error) { return next(error); }
  });

  router.get('/:id', ...tenant, async (req, res, next) => {
    try { return res.json({ customer: await getCustomer(requireObjectId(req.params.id, 'customer id'), req.auth.businessId) }); } catch (error) { return next(error); }
  });

  router.get('/:id/sales', ...tenant, async (req, res, next) => {
    try {
      const result = await getCustomerSales({ businessId: req.auth.businessId, customerId: req.params.id, page: pageNum(req.query.page, 1), limit: pageNum(req.query.limit, 50) });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  router.get('/:id/payments', ...tenant, async (req, res, next) => {
    try {
      const result = await getCustomerPayments({ businessId: req.auth.businessId, customerId: req.params.id, page: pageNum(req.query.page, 1), limit: pageNum(req.query.limit, 50) });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  router.get('/:id/custody', ...tenant, async (req, res, next) => {
    try { return res.json(await getCustomerCustody({ businessId: req.auth.businessId, customerId: req.params.id })); } catch (error) { return next(error); }
  });

  router.get('/:id/due', ...tenant, async (req, res, next) => {
    try { return res.json(await getCustomerDue({ businessId: req.auth.businessId, customerId: req.params.id })); } catch (error) { return next(error); }
  });

  router.get('/:id/due/reconciliation', ...tenantWrite, async (req, res, next) => {
    try { return res.json({ reconciliation: await reconcileCustomerDue({ businessId: req.auth.businessId, customerId: req.params.id }) }); } catch (error) { return next(error); }
  });

  // Pay down a customer's opening due (আগের বাকি); idempotent by key.
  router.post('/:id/opening-due/payments', ...staffWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const result = await recordOpeningDuePayment({
        businessId: req.auth.businessId, actorId: req.auth.userId, customerId: req.params.id,
        amountPoisha: body.amountPoisha, amount: body.amount, method: body.method,
        idempotencyKey: body.idempotencyKey, reference: body.reference, note: body.note, paidAt: body.paidAt,
      });
      return res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (error) { return next(error); }
  });

  router.post('/', ...staffWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const customer = await createCustomer({
        businessId: req.auth.businessId, actorId: req.auth.userId,
        name: body.name, mobile: body.mobile, phone: body.phone, address: body.address, notes: body.notes, location: body.location, status: body.status,
        // Opening due (আগের বাকি) in poisha.
        openingDuePoisha: body.openingDuePoisha, openingDue: body.openingDue,
      });
      return res.status(201).json({ customer });
    } catch (error) { return next(error); }
  });

  router.patch('/:id', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const customer = await updateCustomer({
        businessId: req.auth.businessId, actorId: req.auth.userId, customerId: req.params.id,
        name: body.name, mobile: body.mobile, phone: body.phone, address: body.address, notes: body.notes, location: body.location, status: body.status,
      });
      return res.json({ customer });
    } catch (error) { return next(error); }
  });

  // deactivate (no destructive delete)
  router.post('/:id/deactivate', ...tenantWrite, blockDemo, async (req, res, next) => {
    try {
      const customer = await deactivateCustomer({ businessId: req.auth.businessId, actorId: req.auth.userId, customerId: req.params.id });
      return res.json({ customer });
    } catch (error) { return next(error); }
  });

  return router;
};
