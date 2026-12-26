import express from 'express';
import { blockDemo, withTenant } from '../auth/middleware.js';
import { normalizeIdempotencyKey, requireObjectId } from '../kernel/index.js';
import { cancelTrip, closeTrip, listTrips, startTrip } from '../modules/delivery-trip.service.js';

/**
 * Van Load / Delivery Trip API (/api/delivery-trips) — ভ্যান হিসাব.
 * Owner/admin/staff. Staff act on own trips only (enforced in service
 * from verified role, never body). Subscription lock applies like
 * every module route.
 */
const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

export const createDeliveryTripRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin', 'staff'], { requireActiveSubscription: true });
  const ctx = (req) => ({ businessId: req.auth.businessId, actorId: req.auth.userId, role: req.auth.role });

  router.get('/', ...tenant, async (req, res, next) => {
    try {
      const limit = Number(req.query.limit);
      const result = await listTrips({
        ...ctx(req),
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        limit: Number.isSafeInteger(limit) ? limit : undefined,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  // Load the van (deducts full stock).
  router.post('/', ...tenant, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const result = await startTrip({
        ...ctx(req),
        staffUserId: body.staffUserId,
        driverName: body.driverName,
        items: body.items,
        note: body.note,
        idempotencyKey: normalizeIdempotencyKey(body.idempotencyKey),
      });
      return res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (error) { return next(error); }
  });

  // Close with returns + cash (credits stock, computes mismatch).
  router.post('/:id/close', ...tenant, async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const result = await closeTrip({
        ...ctx(req),
        tripId: requireObjectId(req.params.id, 'trip id'),
        items: body.items,
        cashCollectedPoisha: body.cashCollectedPoisha ?? 0,
        dueGivenPoisha: body.dueGivenPoisha ?? 0,
        expenses: body.expenses ?? [],
        addExpenseToMain: body.addExpenseToMain === true,
        note: body.note,
        idempotencyKey: body.idempotencyKey ? normalizeIdempotencyKey(body.idempotencyKey) : undefined,
      });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  router.post('/:id/cancel', ...tenant, blockDemo, async (req, res, next) => {
    try {
      const result = await cancelTrip({ ...ctx(req), tripId: requireObjectId(req.params.id, 'trip id') });
      return res.json(result);
    } catch (error) { return next(error); }
  });

  return router;
};
