import Business from './business.model.js';
import BusinessMember from './business-member.model.js';
import User from './user.model.js';
import { createTrialSubscription, createUnpaidSubscription } from './subscription.service.js';
import {
  AuthenticationError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../errors.js';
import { inTransaction, requireObjectId, ROLES } from '../kernel/index.js';

/**
 * List all active businesses the user has active membership in.
 * Uses the existing { userId, status } index on BusinessMember.
 */
export const listBusinessesForUser = async (userId) => {
  const userIdObj = requireObjectId(userId, 'user id');

  const memberships = await BusinessMember.find({
    userId: userIdObj,
    status: 'active',
  })
    .select('businessId role')
    .lean();

  if (memberships.length === 0) return [];

  const businessIds = memberships.map((m) => m.businessId);
  const businesses = await Business.find({
    _id: { $in: businessIds },
    status: 'active',
  })
    .select('_id name slug contact address status settings createdAt updatedAt')
    .lean();

  const businessMap = new Map(businesses.map((b) => [String(b._id), b]));

  // Only include businesses that are still active (filter out suspended).
  return memberships
    .filter((m) => businessMap.has(String(m.businessId)))
    .map((m) => ({
      ...businessMap.get(String(m.businessId)),
      role: m.role,
    }));
};

/**
 * Generate a URL-safe slug from a business name.
 */
const slugify = (name) =>
  name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const ADDRESS_FIELDS = ['addressLine1', 'addressLine2', 'city', 'region', 'postalCode', 'country'];

// Sanitize contact — only allow known fields (shared by create + profile update).
const sanitizeContact = (contact) => {
  const sanitized = {};
  if (contact && typeof contact === 'object') {
    if (typeof contact.email === 'string') sanitized.email = contact.email.trim().toLowerCase();
    if (typeof contact.phone === 'string') sanitized.phone = contact.phone.trim();
  }
  return sanitized;
};

// Sanitize address — only allow known fields (shared by create + profile update).
const sanitizeAddress = (address) => {
  const sanitized = {};
  if (address && typeof address === 'object') {
    for (const field of ADDRESS_FIELDS) {
      if (typeof address[field] === 'string') sanitized[field] = address[field].trim();
    }
  }
  return sanitized;
};

/**
 * Create a business and an owner membership for the creator atomically.
 * Prevents mass assignment by accepting only whitelisted fields.
 */
export const createBusiness = async ({ name, slug, contact, address, createdBy }) => {
  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedName || trimmedName.length > 120) {
    throw new ValidationError('Business name is required and must be at most 120 characters.');
  }

  const resolvedSlug = (typeof slug === 'string' && slug.trim())
    ? slug.trim().toLowerCase()
    : slugify(trimmedName);

  if (!resolvedSlug || resolvedSlug.length > 120 || !SLUG_PATTERN.test(resolvedSlug)) {
    throw new ValidationError('Business slug must contain only lowercase letters, numbers, and hyphens.');
  }

  const sanitizedContact = sanitizeContact(contact);
  const sanitizedAddress = sanitizeAddress(address);

  const creatorId = requireObjectId(createdBy, 'user id');

  return inTransaction(async (session) => {
    // Verify creator is an active user. This is a WRITE on the creator's
    // User document, not just a read: resetStaffPassword writes the same
    // document, so a staff member creating their own business at the
    // exact moment their employer resets their (global) password cannot
    // slip past that reset's "no other membership" check — one
    // transaction write-conflicts, retries on a fresh snapshot, and the
    // retried reset sees this new owner membership and is blocked.
    const touched = await User.updateOne(
      { _id: creatorId, status: 'active' },
      { $set: { updatedAt: new Date() } },
      { session },
    );
    if (touched.matchedCount !== 1) throw new AuthenticationError();

    // One free trial per USER (owner policy): eligible only when this
    // user has never claimed it AND owns no other business yet. The
    // owner-membership check covers pre-policy users (no claim stamp,
    // but their existing business already had its free month — existing
    // trials are never touched). Staff/admin memberships do NOT count:
    // a staff member creating their first own business still gets the
    // trial. Concurrency: every create writes this same User document
    // above, so parallel creates write-conflict and retry on a fresh
    // snapshot that sees the winner's owner membership / claim stamp —
    // both can never receive a trial.
    const creator = await User.findById(creatorId).select('freeTrialClaimedAt').session(session).lean();
    const priorOwnerMemberships = await BusinessMember.countDocuments({
      userId: creatorId,
      role: 'owner',
    }).session(session);
    const trialEligible = !creator?.freeTrialClaimedAt && priorOwnerMemberships === 0;

    // Create business.
    const [business] = await Business.create(
      [
        {
          name: trimmedName,
          slug: resolvedSlug,
          contact: sanitizedContact,
          address: sanitizedAddress,
          status: 'active',
        },
      ],
      { session, ordered: true },
    );

    // Create owner membership atomically.
    await BusinessMember.create(
      [
        {
          businessId: business._id,
          userId: creatorId,
          role: 'owner',
          status: 'active',
        },
      ],
      { session, ordered: true },
    );

    // Billing row in the SAME transaction, so a business can never exist
    // without one (or roll back leaving one behind). First business per
    // user: free-first-month trial + atomic claim stamp on the user.
    // Later businesses: unpaid (`expired`) until payment activates them.
    const now = business.createdAt ?? new Date();
    let trialGranted = false;
    if (trialEligible) {
      const claim = await User.updateOne(
        { _id: creatorId, freeTrialClaimedAt: { $exists: false } },
        { $set: { freeTrialClaimedAt: now, freeTrialBusinessId: business._id } },
        { session },
      );
      trialGranted = claim.matchedCount === 1;
    }
    if (trialGranted) {
      await createTrialSubscription({ businessId: business._id, session, now });
    } else {
      await createUnpaidSubscription({ businessId: business._id, session, now });
    }

    return { business, trialGranted };
  });
};

const MEMBER_STATUSES = new Set(['active', 'suspended']);

// Re-check the actor inside the transaction; middleware checks happen before
// untrusted work and must not be the only authorization layer.
// Exported for staff.service, which manages staff accounts owner-only too.
export const assertActiveOwner = async (session, businessId, actorId) => {
  const owner = await BusinessMember.findOne({
    businessId,
    userId: actorId,
    role: 'owner',
    status: 'active',
  })
    .select('_id')
    .session(session)
    .lean();
  if (!owner) throw new ForbiddenError('Only an active business owner can manage members.', 'OWNER_REQUIRED');
};

const loadActiveBusiness = async (session, businessId) => {
  const business = await Business.findOne({ _id: businessId, status: 'active' })
    .select('_id')
    .session(session)
    .lean();
  if (!business) throw new NotFoundError('Business not found.', 'BUSINESS_NOT_FOUND');
  return business;
};

const countActiveOwners = (session, businessId) =>
  BusinessMember.countDocuments({ businessId, role: 'owner', status: 'active' }).session(session);

/**
 * Serialize concurrent membership mutations on the parent Business document.
 * Two owners suspending each other in parallel both read "2 active owners";
 * without this shared write both could commit (write skew) and leave none.
 * MongoDB then reports a transient write conflict and withTransaction retries
 * the callback, which re-reads the now-reduced owner count.
 */
const touchMembershipRevision = (session, businessId) =>
  Business.updateOne({ _id: businessId }, { $inc: { membershipRevision: 1 } }, { session });

/**
 * Change a member's role or status. Owner-only.
 * The final active owner cannot be demoted or suspended.
 */
export const updateBusinessMember = async ({ businessId, userId, role, status, actorId }) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const memberUserId = requireObjectId(userId, 'user id');
  const actorUserId = requireObjectId(actorId, 'user id');

  if (role === undefined && status === undefined) throw new ValidationError('A role or status is required.');
  if (role !== undefined && !ROLES.includes(role)) throw new ValidationError('Role must be owner, admin, or staff.');
  if (status !== undefined && !MEMBER_STATUSES.has(status)) throw new ValidationError('Status must be active or suspended.');

  return inTransaction(async (session) => {
    await assertActiveOwner(session, tenantId, actorUserId);
    await loadActiveBusiness(session, tenantId);

    const membership = await BusinessMember.findOne({ businessId: tenantId, userId: memberUserId }).session(session);
    if (!membership) throw new NotFoundError('Business member not found.', 'MEMBER_NOT_FOUND');

    const nextRole = role ?? membership.role;
    const nextStatus = status ?? membership.status;
    const losesActiveOwner = membership.status === 'active'
      && membership.role === 'owner'
      && (nextStatus !== 'active' || nextRole !== 'owner');

    if (losesActiveOwner) {
      const activeOwners = await countActiveOwners(session, tenantId);
      if (activeOwners <= 1) {
        throw new ConflictError('A business must keep at least one active owner.', 'LAST_OWNER');
      }
    }

    await touchMembershipRevision(session, tenantId);
    membership.role = nextRole;
    membership.status = nextStatus;
    await membership.save({ session });
    return membership.toObject();
  });
};

/**
 * Remove a membership. Owner-only.
 * The final active owner cannot be removed.
 */
export const removeBusinessMember = async ({ businessId, userId, actorId }) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const memberUserId = requireObjectId(userId, 'user id');
  const actorUserId = requireObjectId(actorId, 'user id');

  return inTransaction(async (session) => {
    await assertActiveOwner(session, tenantId, actorUserId);
    await loadActiveBusiness(session, tenantId);

    const membership = await BusinessMember.findOne({ businessId: tenantId, userId: memberUserId }).session(session);
    if (!membership) throw new NotFoundError('Business member not found.', 'MEMBER_NOT_FOUND');

    if (membership.status === 'active' && membership.role === 'owner') {
      const activeOwners = await countActiveOwners(session, tenantId);
      if (activeOwners <= 1) {
        throw new ConflictError('A business must keep at least one active owner.', 'LAST_OWNER');
      }
    }

    await touchMembershipRevision(session, tenantId);
    await membership.deleteOne({ session });
    return { removed: true };
  });
};

/**
 * Update a business profile. Owner-only (re-checked in the transaction,
 * like every membership mutation). Editable: `name`, `contact` ({ email,
 * phone }) and `address` (the six model fields). The slug is the business's
 * public identifier and is NEVER editable — it, `status`, `multiWarehouse`
 * and any other body field are ignored (whitelist, mirroring createBusiness
 * mass-assignment prevention). Contact/address updates merge per field: a
 * provided string replaces the stored value, an empty string clears it, an
 * omitted field is left untouched. Model validators (email format, field
 * lengths) still run on save.
 */
const sanitizeSettings = (settings) => {
  const patch = {};
  if ('deliveryChargePoisha' in settings) {
    const v = settings.deliveryChargePoisha;
    if (!Number.isInteger(v) || v < 0 || v > 10000000) throw new ValidationError('Delivery charge must be integer poisha between 0 and 10000000.');
    patch.deliveryChargePoisha = v;
  }
  if ('lowStockThreshold' in settings) {
    const v = settings.lowStockThreshold;
    if (!Number.isInteger(v) || v < 1 || v > 1000) throw new ValidationError('Low-stock threshold must be a whole number between 1 and 1000.');
    patch.lowStockThreshold = v;
  }
  if ('offerNote' in settings) {
    const v = typeof settings.offerNote === 'string' ? settings.offerNote.trim() : null;
    if (v === null || v.length > 200) throw new ValidationError('Offer note must be text of at most 200 characters.');
    patch.offerNote = v;
  }
  return patch;
};

export const updateBusinessProfile = async ({ businessId, tenantBusinessId, name, contact, address, settings, actorId }) => {
  const targetId = requireObjectId(businessId, 'business id');
  const actorUserId = requireObjectId(actorId, 'user id');

  // The tenant context comes from the verified X-Business-Id header; a
  // profile update may only ever target that same business. A mismatch is
  // reported as not-found so another tenant's existence is never confirmed.
  if (tenantBusinessId !== undefined && tenantBusinessId !== null
    && String(requireObjectId(tenantBusinessId, 'business id')) !== String(targetId)) {
    throw new NotFoundError('Business not found.', 'BUSINESS_NOT_FOUND');
  }

  if (name === undefined && contact === undefined && address === undefined && settings === undefined) {
    throw new ValidationError('A name, contact, address, or settings is required.');
  }
  if (settings !== undefined && (typeof settings !== 'object' || settings === null || Array.isArray(settings))) {
    throw new ValidationError('Settings must be an object.');
  }
  const settingsPatch = settings !== undefined ? sanitizeSettings(settings) : undefined;
  if (settingsPatch !== undefined && Object.keys(settingsPatch).length === 0 && name === undefined && contact === undefined && address === undefined) {
    throw new ValidationError('No known settings field was provided.');
  }
  if (contact !== undefined && (typeof contact !== 'object' || contact === null || Array.isArray(contact))) {
    throw new ValidationError('Contact must be an object.');
  }
  if (address !== undefined && (typeof address !== 'object' || address === null || Array.isArray(address))) {
    throw new ValidationError('Address must be an object.');
  }

  // Same name rule as createBusiness.
  let trimmedName;
  if (name !== undefined) {
    trimmedName = typeof name === 'string' ? name.trim() : '';
    if (!trimmedName || trimmedName.length > 120) {
      throw new ValidationError('Business name is required and must be at most 120 characters.');
    }
  }

  return inTransaction(async (session) => {
    await assertActiveOwner(session, targetId, actorUserId);
    const business = await Business.findOne({ _id: targetId, status: 'active' }).session(session);
    if (!business) throw new NotFoundError('Business not found.', 'BUSINESS_NOT_FOUND');

    if (trimmedName !== undefined) business.name = trimmedName;

    if (contact !== undefined) {
      const merged = { ...(business.contact?.toObject() ?? {}) };
      const patch = sanitizeContact(contact);
      for (const field of ['email', 'phone']) {
        if (field in patch) {
          if (patch[field]) merged[field] = patch[field];
          else delete merged[field]; // empty string clears the field
        }
      }
      business.contact = merged;
    }

    if (address !== undefined) {
      const merged = { ...(business.address?.toObject() ?? {}) };
      const patch = sanitizeAddress(address);
      for (const field of ADDRESS_FIELDS) {
        if (field in patch) {
          if (patch[field]) merged[field] = patch[field];
          else delete merged[field]; // empty string clears the field
        }
      }
      business.address = merged;
    }

    if (settingsPatch !== undefined) {
      business.settings = { ...(business.settings?.toObject() ?? {}), ...settingsPatch };
    }

    await business.save({ session });
    return business.toObject();
  });
};
