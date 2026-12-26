import mongoose from 'mongoose';
import Business from '../modules/business.model.js';
import BusinessMember from '../modules/business-member.model.js';
import Subscription from '../modules/subscription.model.js';
import User from '../modules/user.model.js';
import { effectiveStatus } from '../modules/subscription.service.js';
import { fromNodeHeaders } from 'better-auth/node';

// The shared one-click demo account (credentials are public by design).
// It may explore and enter example hisab, but must never lock everyone
// out or spend money: sensitive writes are blocked server-side.
export const DEMO_OWNER_EMAIL = 'demo@gashisab.app';
export const isDemoEmail = (email) => email?.toLowerCase() === DEMO_OWNER_EMAIL;

export const blockDemo = (req, res, next) => {
  if (!req.auth?.isDemo) return next();
  return res.status(403).json({
    error: 'Demo account-e ei kaj kora jabe na. Nijer account khulle sob feature paben.',
    code: 'DEMO_RESTRICTED',
  });
};

/**
 * Better Auth account actions the demo user must never perform:
 * password/email change or account deletion would lock every visitor
 * out of the shared demo. Runs before the Better Auth handler; only
 * these paths pay the session lookup.
 */
const DEMO_BLOCKED_AUTH_PATHS = new Set([
  '/change-password', '/set-password', '/change-email', '/update-user', '/delete-user',
]);
export const blockDemoAuthAction = (auth) => async (req, res, next) => {
  if (req.method !== 'POST' || !DEMO_BLOCKED_AUTH_PATHS.has(req.path)) return next();
  try {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (isDemoEmail(session?.user?.email)) {
      return res.status(403).json({
        error: 'Demo account-er password/email change kora jabe na.',
        code: 'DEMO_RESTRICTED',
      });
    }
    return next();
  } catch (error) { return next(error); }
};

export const requireAuthentication = (auth) => async (req, res, next) => {
  try {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session?.user?.id || !mongoose.isValidObjectId(session.user.id)) {
      return res.status(401).json({ error: 'Authentication required.', code: 'AUTHENTICATION_REQUIRED' });
    }
    const user = await User.findOne({ _id: session.user.id, status: 'active' }).select('_id email').lean();
    if (!user) return res.status(401).json({ error: 'Authentication required.', code: 'AUTHENTICATION_REQUIRED' });
    req.auth = { userId: String(user._id), isDemo: isDemoEmail(user.email) };
    return next();
  } catch (error) {
    return next(error);
  }
};

export const requireTenant = async (req, res, next) => {
  const requestedBusinessId = req.get('x-business-id');
  if (!req.auth?.userId) {
    return res.status(401).json({ error: 'Authentication required.', code: 'AUTHENTICATION_REQUIRED' });
  }
  if (typeof requestedBusinessId !== 'string' || !/^[a-f\d]{24}$/i.test(requestedBusinessId)
      || !mongoose.isValidObjectId(requestedBusinessId)) {
    return res.status(400).json({ error: 'A valid X-Business-Id is required.', code: 'INVALID_BUSINESS_ID' });
  }
  try {
    const businessId = new mongoose.Types.ObjectId(requestedBusinessId);
    const [business, membership] = await Promise.all([
      Business.findOne({ _id: businessId }).select('_id status').lean(),
      BusinessMember.findOne({ businessId, userId: req.auth.userId, status: 'active' }).select('role').lean(),
    ]);
    // A soft-deleted business is a distinct, explicit dead end: every
    // tenant route for it fails here, before any module code runs.
    if (business?.status === 'deleted') {
      return res.status(403).json({ error: 'This business has been deleted.', code: 'BUSINESS_DELETED' });
    }
    if (!business || business.status !== 'active' || !membership) {
      return res.status(403).json({ error: 'Active business membership required.', code: 'TENANT_ACCESS_DENIED' });
    }
    req.auth.businessId = String(business._id);
    req.auth.role = membership.role;
    return next();
  } catch (error) {
    return next(error);
  }
};

const ROLES = new Set(['owner', 'admin', 'staff']);
export const requireRole = (...allowedRoles) => {
  if (allowedRoles.length === 0 || allowedRoles.some((role) => !ROLES.has(role))) {
    throw new Error('requireRole needs one or more known business roles.');
  }
  const allowed = new Set(allowedRoles);
  return (req, res, next) => {
    if (!req.auth?.businessId || !req.auth.role) {
      return res.status(403).json({ error: 'Tenant authorization required.', code: 'TENANT_AUTHORIZATION_REQUIRED' });
    }
    if (!allowed.has(req.auth.role)) {
      return res.status(403).json({ error: 'Insufficient business role.', code: 'INSUFFICIENT_ROLE' });
    }
    return next();
  };
};

/**
 * Subscription enforcement for MODULE routes (owner policy, no grace
 * period): when the business's subscription period has ended
 * (`expired`) or an admin cancelled it (`cancelled`), the app locks —
 * reads AND writes — with a typed 403 SUBSCRIPTION_INACTIVE carrying
 * the status. Only the billing path stays usable, and it does NOT use
 * this guard: the subscription router (status, checkout, claims,
 * cancel-request) and the businesses router (list/switch) stay open so
 * a locked dealer can always renew. A business with NO subscription
 * row is locked too ('none') — trial rows are auto-created with the
 * business, so a missing row must never fail open on money access.
 * Runs after `requireTenant`, so `req.auth.businessId` is verified.
 */
export const requireActiveSubscription = async (req, res, next) => {
  try {
    if (!req.auth?.businessId) {
      return res.status(403).json({ error: 'Tenant authorization required.', code: 'TENANT_AUTHORIZATION_REQUIRED' });
    }
    const row = await Subscription.findOne({ businessId: req.auth.businessId })
      .select('status currentPeriodEnd')
      .lean();
    const status = row ? effectiveStatus(row, new Date()) : 'none';
    if (status !== 'trial' && status !== 'active') {
      return res.status(403).json({
        error: 'Your subscription is not active. Renew to keep using GasHisab.',
        code: 'SUBSCRIPTION_INACTIVE',
        subscriptionStatus: status,
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * Reusable tenant guard chain for mutating and tenant-scoped routes.
 *
 * Order: authenticated session -> verified active membership -> role policy.
 * `requireTenant` derives `businessId` from the validated X-Business-Id header
 * plus a database check of an active Business and active BusinessMember row.
 * Callers must read `req.auth.businessId`; request body/query values are never
 * consulted here.
 *
 * The resolved context is frozen so a handler cannot be tricked into
 * overwriting `businessId` with untrusted input.
 *
 * `options.requireActiveSubscription` appends the subscription lock
 * (see above) — module routers opt in; account/billing routers don't.
 */
export const withTenant = (auth, roles = [], options = {}) => {
  if (!Array.isArray(roles)) throw new Error('withTenant roles must be an array.');
  const guards = [requireAuthentication(auth), requireTenant];
  if (roles.length > 0) guards.push(requireRole(...roles));
  guards.push((req, _res, next) => {
    Object.freeze(req.auth);
    next();
  });
  if (options.requireActiveSubscription) guards.push(requireActiveSubscription);
  return guards;
};

// Platform-level admin guard. Verifies the Better Auth session AND checks the
// database user's platformRole. This is separate from business roles (owner/
// admin/staff) which are scoped to a tenant. Only users with platformRole
// 'super_admin' (set exclusively via the one-time bootstrap script) pass.
//
// Platform admin is NOT a tenant role: it never grants implicit access to a
// business's data. Tenant routes still require an active BusinessMember row.
export const requirePlatformAdmin = (auth) => async (req, res, next) => {
  try {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session?.user?.id || !mongoose.isValidObjectId(session.user.id)) {
      return res.status(401).json({ error: 'Authentication required.', code: 'AUTHENTICATION_REQUIRED' });
    }
    // Re-check active status AND platform role against the database on every
    // request. Session data alone is not trusted for privilege decisions.
    const user = await User.findOne({
      _id: session.user.id,
      status: 'active',
      platformRole: 'super_admin',
    }).select('_id').lean();
    if (!user) return res.status(403).json({ error: 'Platform admin access required.', code: 'PLATFORM_ADMIN_REQUIRED' });
    req.auth = { userId: String(user._id), platformRole: 'super_admin' };
    return next();
  } catch (error) {
    return next(error);
  }
};
