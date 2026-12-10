import express from 'express';
import { withTenant } from '../auth/middleware.js';
import { normalizeIdempotencyKey, requireObjectId } from '../kernel/index.js';
import { createRefillRate, dispatchRefillBatch, getRefillBatch, getSupplierAccountSummary, listRefillBatches, listRefillRates, recordRefillReceipt, recordReplacementReceipt, recordSupplierPayment, resolveRefillIssue } from '../modules/refill.service.js';

/**
 * Tenant-secure Refill API — the CORE LPG workflow: a dealer dispatches EMPTY
 * cylinders to a plant (supplier), receives FILLED cylinders back, and is
 * charged per FULL cylinder actually received at the rate snapshotted at
 * dispatch. Rates are append-only versions (a "new rate" supersedes; history
 * is never edited). `businessId` comes only from the verified tenant context
 * (X-Business-Id header flow); actor ids are `req.auth.userId`; neither is
 * ever read from the request body. Owner/admin only (reads too) —
 * staff never see plant/refill money.
 *
 * Mounts:
 *   /api/refill-rates   — createRefillRateRouter
 *   /api/refill-batches — createRefillBatchRouter (dispatch + receipts)
 *   /api/refills        — createRefillRouter (issue resolutions, replacement
 *                         receipts, supplier payments, supplier refill account)
 *
 * Reads: rates and batches are listable (owner/admin, paginated) and a
 * batch detail returns its receipts, issue resolutions, replacement
 * receipts and payments. Rates stay append-only — there is no rate update
 * or delete endpoint by design.
 */
const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const pageNum = (v, d) => { const n = Number(v); return Number.isSafeInteger(n) && n >= 1 ? n : d; };
const queryString = (v) => (typeof v === 'string' && v.trim() ? v : undefined);

export const createRefillRateRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true }); // owner/admin only — staff have no access to this module
  const tenantWrite = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true });

  // list rate versions (newest first); filter by supplierId / productId
  router.get('/', ...tenant, async (req, res, next) => {
    try {
      const result = await listRefillRates({
        businessId: req.auth.businessId,
        requestedBy: req.auth.userId,
        supplierId: queryString(req.query.supplierId),
        productId: queryString(req.query.productId),
        page: pageNum(req.query.page, 1),
        limit: pageNum(req.query.limit, 50),
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // register a new rate version for supplier + product (size/brand snapshot
  // is taken from the product by the service); history is never overwritten
  router.post('/', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const rate = await createRefillRate({
        businessId: req.auth.businessId, // verified tenant
        supplierId: body.supplierId,
        productId: body.productId,
        unitRatePoisha: body.unitRatePoisha,
        effectiveFrom: body.effectiveFrom,
        createdBy: req.auth.userId, // verified actor
      });
      return res.status(201).json({ rate });
    } catch (error) { return next(error); }
  });

  return router;
};

export const createRefillBatchRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true }); // owner/admin only — staff have no access to this module
  const tenantWrite = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true });

  // list batches (newest dispatch first); filter by supplierId / status
  router.get('/', ...tenant, async (req, res, next) => {
    try {
      const result = await listRefillBatches({
        businessId: req.auth.businessId,
        requestedBy: req.auth.userId,
        supplierId: queryString(req.query.supplierId),
        status: queryString(req.query.status),
        page: pageNum(req.query.page, 1),
        limit: pageNum(req.query.limit, 50),
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // batch detail incl. receipts, issue resolutions, replacement receipts, payments
  router.get('/:id', ...tenant, async (req, res, next) => {
    try {
      const batch = await getRefillBatch({
        businessId: req.auth.businessId,
        batchId: requireObjectId(req.params.id, 'refill batch id'),
        requestedBy: req.auth.userId,
      });
      return res.json({ batch });
    } catch (error) { return next(error); }
  });

  // dispatch a batch of empty cylinders to the plant; idempotent by
  // (businessId, dispatchNumber) inside the service; decrements empty stock
  router.post('/', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const batch = await dispatchRefillBatch({
        businessId: req.auth.businessId,
        supplierId: body.supplierId,
        dispatchNumber: body.dispatchNumber,
        items: body.items,
        dispatchedAt: body.dispatchedAt,
        createdBy: req.auth.userId,
      });
      return res.status(201).json({ batch });
    } catch (error) { return next(error); }
  });

  // record a (possibly partial) receipt against a dispatched batch; charge
  // is computed by the service on fullQty received only; rejected/damaged
  // quantities land in their own stock buckets; idempotent by key
  router.post('/:id/receipts', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const receipt = await recordRefillReceipt({
        businessId: req.auth.businessId,
        batchId: requireObjectId(req.params.id, 'refill batch id'),
        idempotencyKey: normalizeIdempotencyKey(body.idempotencyKey), // required
        items: body.items,
        receivedAt: body.receivedAt,
        note: body.note,
        receivedBy: req.auth.userId,
      });
      return res.status(201).json({ receipt });
    } catch (error) { return next(error); }
  });

  return router;
};

export const createRefillRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true }); // owner/admin only — staff have no access to this module
  const tenantWrite = withTenant(auth, ['owner', 'admin'], { requireActiveSubscription: true });

  // resolve rejected/damaged cylinders from a receipt: replace | return | hold
  // (a held resolution may later be superseded by a replace/return one)
  router.post('/receipts/:receiptId/issues', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const resolution = await resolveRefillIssue({
        businessId: req.auth.businessId,
        receiptId: requireObjectId(req.params.receiptId, 'refill receipt id'),
        receiptItemId: body.receiptItemId,
        condition: body.condition,
        quantity: body.quantity,
        action: body.action,
        supersedesResolutionId: body.supersedesResolutionId,
        replacementChargePoisha: body.replacementChargePoisha,
        idempotencyKey: normalizeIdempotencyKey(body.idempotencyKey),
        resolvedBy: req.auth.userId,
      });
      return res.status(201).json({ resolution });
    } catch (error) { return next(error); }
  });

  // record physical receipt of replacement cylinders for a 'replace' resolution
  router.post('/issues/:resolutionId/replacement-receipts', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const replacementReceipt = await recordReplacementReceipt({
        businessId: req.auth.businessId,
        resolutionId: requireObjectId(req.params.resolutionId, 'refill issue resolution id'),
        idempotencyKey: normalizeIdempotencyKey(body.idempotencyKey),
        quantity: body.quantity,
        chargePoisha: body.chargePoisha,
        receivedAt: body.receivedAt,
        note: body.note,
        receivedBy: req.auth.userId,
      });
      return res.status(201).json({ replacementReceipt });
    } catch (error) { return next(error); }
  });

  // record a payment to the plant for a refill batch (timing: dispatch |
  // receiving | later; a receiving payment must reference its receipt);
  // with NO batchId this is a standalone plant ADVANCE (sourceType
  // 'advance', timing must be 'later', no receipt allowed) that the
  // supplier account applies to charges oldest-first; refill payments
  // stay separate from new-cylinder purchase payments
  router.post('/payments', ...tenantWrite, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const payment = await recordSupplierPayment({
        businessId: req.auth.businessId,
        supplierId: body.supplierId,
        batchId: body.batchId,
        receiptId: body.receiptId,
        idempotencyKey: normalizeIdempotencyKey(body.idempotencyKey),
        amountPoisha: body.amountPoisha,
        method: body.method,
        timing: body.timing,
        reference: body.reference,
        note: body.note,
        paidBy: req.auth.userId,
      });
      return res.status(201).json({ payment });
    } catch (error) { return next(error); }
  });

  // supplier refill account: charges (receipts + replacements) - payments
  router.get('/suppliers/:supplierId/account', ...tenant, async (req, res, next) => {
    try {
      const summary = await getSupplierAccountSummary({
        businessId: req.auth.businessId,
        supplierId: requireObjectId(req.params.supplierId, 'supplier id'),
        requestedBy: req.auth.userId,
      });
      return res.json({ summary });
    } catch (error) { return next(error); }
  });

  return router;
};
