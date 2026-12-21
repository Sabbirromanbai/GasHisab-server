import express from 'express';
import { requireAuthentication } from '../auth/middleware.js';
import { recordHeartbeat } from '../modules/presence.service.js';

/**
 * Presence heartbeat — dashboard pings every ~60s while open with only
 * the section name (e.g. "sales"). Privacy-safe: no IP/location/content
 * is stored. Powers the admin "online now / last seen / regular" view.
 */
export const createPresenceRouter = (auth) => {
  const router = express.Router();
  router.post('/heartbeat', requireAuthentication(auth), async (req, res, next) => {
    try {
      const section = typeof req.body?.section === 'string' ? req.body.section : undefined;
      const result = await recordHeartbeat({ userId: req.auth.userId, section });
      return res.json(result);
    } catch (error) { return next(error); }
  });
  return router;
};
