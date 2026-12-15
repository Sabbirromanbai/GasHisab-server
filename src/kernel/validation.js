/**
 * Shared domain validation and stable constants.
 *
 * All database values are language-neutral (codes only); English/Bangla labels live
 * in the UI layer. Validators throw ValidationError so services never guess status
 * codes from message text.
 */
import mongoose from 'mongoose';
import { ValidationError } from '../errors.js';

export const ROLES = Object.freeze(['owner', 'admin', 'staff']);
export const BUSINESS_STATUSES = Object.freeze(['active', 'suspended']);
export const MEMBER_STATUSES = Object.freeze(['active', 'suspended']);

const MAX_STRING_LENGTH = 1000;

/**
 * Parse and validate a MongoDB ObjectId.
 *
 * @param {unknown} value
 * @param {string} field - Field name for the error message.
 * @returns {mongoose.Types.ObjectId}
 */
export const requireObjectId = (value, field) => {
  if (!mongoose.isValidObjectId(value)) {
    throw new ValidationError(`A valid ${field} is required.`, 'VALIDATION_ERROR');
  }
  return new mongoose.Types.ObjectId(value);
};

export const isObjectId = (value) => mongoose.isValidObjectId(value);

/** Hard cap for batch id lists (`?ids=id1,id2,…`); one frontend page is 50. */
export const MAX_BATCH_IDS = 200;

const OBJECT_ID_HEX = /^[0-9a-fA-F]{24}$/;

/**
 * Parse a batch id list for `?ids=` endpoints. Accepts a comma-separated
 * string, an array of ids / comma-separated strings (repeated query param),
 * or ObjectId instances (service-level callers). Blank segments are ignored;
 * duplicates collapse, first-seen order is preserved.
 *
 * Malformed entries are a client error (`INVALID_IDS`) — silently dropping
 * them would hide frontend bugs. Well-formed ids that belong to another
 * tenant (or do not exist) are NOT rejected here; batch services omit them
 * from the result, so a foreign id is indistinguishable from a missing one.
 * More than `max` raw entries is `TOO_MANY_IDS`, checked before dedupe so
 * the bound also caps parsing work.
 *
 * @returns {mongoose.Types.ObjectId[]} deduped ids in input order
 */
export const parseBatchIds = (value, { field = 'ids', max = MAX_BATCH_IDS } = {}) => {
  const raw = [];
  const collect = (entry) => {
    if (entry instanceof mongoose.Types.ObjectId) { raw.push(String(entry)); return; }
    if (typeof entry !== 'string') {
      throw new ValidationError(`${field} must be a comma-separated list of ids.`, 'INVALID_IDS');
    }
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (trimmed !== '') raw.push(trimmed);
    }
  };
  if (Array.isArray(value)) value.forEach(collect);
  else if (value !== undefined && value !== null) collect(value);

  if (raw.length === 0) {
    throw new ValidationError(`${field} is required (comma-separated ids).`, 'INVALID_IDS');
  }
  if (raw.length > max) {
    throw new ValidationError(`${field} must contain at most ${max} ids.`, 'TOO_MANY_IDS');
  }
  const seen = new Set();
  const ids = [];
  for (const entry of raw) {
    if (!OBJECT_ID_HEX.test(entry)) {
      throw new ValidationError(`${field} contains an invalid id.`, 'INVALID_IDS');
    }
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(new mongoose.Types.ObjectId(key));
  }
  return ids;
};

/**
 * Validate a non-empty string, trimmed, with an optional max length.
 *
 * @param {unknown} value
 * @param {string} field
 * @param {object} [options]
 * @param {number} [options.max=MAX_STRING_LENGTH]
 * @returns {string}
 */
export const requireNonEmptyString = (value, field, { max = MAX_STRING_LENGTH } = {}) => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${field} is required.`, 'INVALID_STRING');
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new ValidationError(`${field} must be at most ${max} characters.`, 'STRING_TOO_LONG');
  }
  return trimmed;
};

/**
 * Validate a business role.
 *
 * @param {unknown} role
 * @returns {string}
 */
export const requireRole = (role) => {
  if (!ROLES.includes(role)) {
    throw new ValidationError(`Role must be one of: ${ROLES.join(', ')}.`, 'INVALID_ROLE');
  }
  return role;
};

/**
 * Validate a business/member status.
 *
 * @param {unknown} status
 * @param {'business'|'member'} [scope='business']
 * @returns {string}
 */
export const requireStatus = (status, scope = 'business') => {
  const allowed = scope === 'member' ? MEMBER_STATUSES : BUSINESS_STATUSES;
  if (!allowed.includes(status)) {
    throw new ValidationError(
      `${scope} status must be one of: ${allowed.join(', ')}.`,
      'INVALID_STATUS',
    );
  }
  return status;
};
