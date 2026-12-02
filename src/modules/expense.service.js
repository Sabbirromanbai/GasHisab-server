/**
 * Expense Management Foundation (Phase 2 Step 8).
 *
 * Dealer-recorded business expenses (transport, godown rent, staff, fuel,
 * ...) in integer poisha. Categories are tenant-owned: a starter set of
 * defaults is seeded per business and dealers may add their own; categories
 * are deactivated, never deleted. Expenses are financial records: they are
 * NEVER hard-deleted and never edited in place — a mistake is corrected by
 * `voidExpense` (`status: 'voided'` + audit trail), and voided rows are
 * excluded from every total (dashboard month expense, reports), exactly
 * like cancelled sales. `businessId` from verified auth only; creation is
 * idempotent (`runIdempotently`) and the server-generated `expenseNumber`
 * comes from the per-tenant `expense` sequence (`nextSequence`), so a
 * rolled-back transaction never consumes a number.
 */
import mongoose from 'mongoose';
import Business from './business.model.js';
import BusinessMember from './business-member.model.js';
import Expense from './expense.model.js';
import ExpenseCategory from './expense-category.model.js';
import User from './user.model.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import {
  formatDocumentNumber, generateRequestHash, nextSequence, normalizeIdempotencyKey, requireObjectId, runIdempotently,
} from '../kernel/index.js';
import { dhakaMonthRange } from './report.service.js';

const MAX = 1000;
const PAYMENT_METHODS = new Set(['cash', 'bkash', 'nagad', 'bank', 'other']); // Cash, bKash, Nagad, Bank, Others

/** Starter categories seeded once per business (dealer may add more). */
export const DEFAULT_EXPENSE_CATEGORIES = Object.freeze([
  'Transport', 'Godown Rent', 'Staff', 'Fuel', 'Utilities', 'Miscellaneous',
]);

const requireTenant = (businessId) => requireObjectId(businessId, 'business id');
const requireActor = async (actorId, businessId, session) => {
  const id = requireObjectId(actorId, 'actor id');
  const actor = await User.exists({ _id: id, status: 'active' }).session(session ?? null);
  const membership = await BusinessMember.exists({ businessId, userId: id, status: 'active' }).session(session ?? null);
  if (!actor || !membership) throw new NotFoundError('An active business member was not found.', 'ACTOR_NOT_FOUND');
  return id;
};
const requireActiveBusiness = async (businessId, session) => {
  const business = await Business.exists({ _id: businessId, status: 'active' }).session(session ?? null);
  if (!business) throw new NotFoundError('Active business was not found.', 'BUSINESS_NOT_FOUND');
};

const optionalString = (value, field, max = 120) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string.`, 'INVALID_STRING');
  const t = value.trim();
  if (t.length > max) throw new ValidationError(`${field} must be at most ${max} characters.`, 'STRING_TOO_LONG');
  return t === '' ? undefined : t;
};
const requireCategoryName = (name) => {
  if (typeof name !== 'string' || name.trim() === '') throw new ValidationError('Category name is required.', 'INVALID_CATEGORY_NAME');
  if (name.trim().length > 60) throw new ValidationError('Category name must be at most 60 characters.', 'STRING_TOO_LONG');
  return name.trim();
};
const pageParams = (page, limit) => {
  const p = Number.isSafeInteger(page) ? Math.max(1, page) : 1;
  const l = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;
  return { page: p, limit: l };
};

// ---------- categories ----------

/** Idempotently seed the starter categories for a business (upsert on nameKey). */
export const ensureDefaultExpenseCategories = async (businessId, actorId, session) => {
  const tenantId = requireTenant(businessId);
  for (const name of DEFAULT_EXPENSE_CATEGORIES) {
    await ExpenseCategory.updateOne(
      { businessId: tenantId, nameKey: name.toLowerCase() },
      { $setOnInsert: { businessId: tenantId, name, nameKey: name.toLowerCase(), isDefault: true, status: 'active', createdBy: actorId } },
      { upsert: true, session: session ?? null, runValidators: true },
    );
  }
};

export const createExpenseCategory = async ({ businessId, actorId, name, session: providedSession } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId, providedSession ?? null);
  const actor = await requireActor(actorId, tenantId, providedSession ?? null);
  const cleanName = requireCategoryName(name);
  await ensureDefaultExpenseCategories(tenantId, actor, providedSession ?? null);
  const existing = await ExpenseCategory.findOne({ businessId: tenantId, nameKey: cleanName.toLowerCase() })
    .select('_id').session(providedSession ?? null).lean();
  if (existing) throw new ConflictError('An expense category with this name already exists in this business.', 'DUPLICATE_EXPENSE_CATEGORY');
  const [category] = await ExpenseCategory.create([{
    businessId: tenantId, name: cleanName, nameKey: cleanName.toLowerCase(), isDefault: false, status: 'active', createdBy: actor,
  }], { session: providedSession ?? null });
  return category;
};

/** List categories (defaults are seeded on first access). Inactive hidden unless asked. */
export const listExpenseCategories = async ({ businessId, actorId, includeInactive = false, session: providedSession } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId, providedSession ?? null);
  const actor = await requireActor(actorId, tenantId, providedSession ?? null);
  await ensureDefaultExpenseCategories(tenantId, actor, providedSession ?? null);
  const filter = { businessId: tenantId };
  if (!includeInactive) filter.status = 'active';
  return ExpenseCategory.find(filter).sort({ name: 1 }).session(providedSession ?? null).lean();
};

export const getExpenseCategory = async (categoryId, businessId, { session } = {}) => {
  if (!mongoose.isValidObjectId(categoryId)) throw new NotFoundError('Expense category not found.', 'EXPENSE_CATEGORY_NOT_FOUND');
  const tenantId = requireTenant(businessId);
  const category = await ExpenseCategory.findOne({ _id: categoryId, businessId: tenantId }).session(session ?? null).lean();
  if (!category) throw new NotFoundError('Expense category not found.', 'EXPENSE_CATEGORY_NOT_FOUND'); // cross-business => not-found
  return category;
};

/** Deactivate a category (no destructive delete; mirrors deactivateCustomer). */
export const deactivateExpenseCategory = async ({ businessId, actorId, categoryId, session: providedSession } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId, providedSession ?? null);
  await requireActor(actorId, tenantId, providedSession ?? null);
  const id = requireObjectId(categoryId, 'expense category id');
  const category = await ExpenseCategory.findOne({ _id: id, businessId: tenantId }).session(providedSession ?? null);
  if (!category) throw new NotFoundError('Expense category not found.', 'EXPENSE_CATEGORY_NOT_FOUND');
  category.status = 'inactive';
  await category.save();
  return category;
};

const requireOwnedActiveCategory = async (businessId, categoryId, actorId, session) => {
  if (categoryId === undefined || categoryId === null || categoryId === '') {
    throw new ValidationError('categoryId is required.', 'INVALID_CATEGORY');
  }
  await ensureDefaultExpenseCategories(businessId, actorId, session);
  const id = requireObjectId(categoryId, 'expense category id');
  const category = await ExpenseCategory.findOne({ _id: id, businessId }).session(session).lean();
  if (!category) throw new NotFoundError('Expense category not found.', 'EXPENSE_CATEGORY_NOT_FOUND'); // cross-business => not-found
  if (category.status !== 'active') throw new ValidationError('Expense category is not active.', 'EXPENSE_CATEGORY_INACTIVE');
  return category;
};

// ---------- expenses ----------

/**
 * Create + post an Expense. Atomic; transaction-safe; idempotent.
 * `expenseNumber` is server-generated from the per-tenant `expense`
 * sequence inside the same transaction (rollback never consumes a number).
 */
export const createExpense = async ({
  businessId, actorId, categoryId, amountPoisha, expenseDate, method,
  note, reference, idempotencyKey, session: providedSession,
} = {}) => {
  const tenantId = requireTenant(businessId);
  const actor = requireObjectId(actorId, 'actor id');
  const key = normalizeIdempotencyKey(idempotencyKey);
  if (!Number.isSafeInteger(amountPoisha) || amountPoisha < 1) {
    throw new ValidationError('amountPoisha must be a positive whole number of poisha.', 'INVALID_AMOUNT');
  }
  if (!PAYMENT_METHODS.has(method)) throw new ValidationError('method must be one of: cash, bkash, nagad, bank, other.', 'INVALID_METHOD');
  if (expenseDate !== undefined && expenseDate !== null && Number.isNaN(new Date(expenseDate).getTime())) {
    throw new ValidationError('expenseDate must be a valid date.', 'INVALID_DATE');
  }
  const categoryRef = categoryId ?? null;
  const cleanNote = optionalString(note, 'note', MAX);
  const cleanReference = optionalString(reference, 'reference', 120);

  // `requestHash` FULL canonical payload (mirrors createSale).
  const requestHash = generateRequestHash({
    businessId: tenantId, actorId: actor, categoryId: categoryRef ? String(categoryRef) : null,
    amountPoisha, expenseDate: expenseDate ? new Date(expenseDate).toISOString() : null,
    method, note: cleanNote ?? null, reference: cleanReference ?? null,
  });

  return runIdempotently({
    model: Expense,
    filter: { businessId: tenantId, idempotencyKey: key },
    requestHash,
    authorize: async () => { await requireActiveBusiness(tenantId, providedSession ?? null); await requireActor(actor, tenantId, providedSession ?? null); },
    work: async (session) => {
      const category = await requireOwnedActiveCategory(tenantId, categoryRef, actor, session);
      const seq = await nextSequence(tenantId, 'expense', session);
      const [expense] = await Expense.create([{
        businessId: tenantId,
        expenseNumber: formatDocumentNumber('EXP', seq),
        categoryId: category._id, category: category.name, // name snapshot; history never rewritten
        amountPoisha,
        expenseDate: expenseDate ? new Date(expenseDate) : undefined,
        method, note: cleanNote, reference: cleanReference,
        status: 'posted', createdBy: actor, idempotencyKey: key, requestHash,
      }], { session, ordered: true });
      return expense;
    },
    session: providedSession,
  });
};

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Parse a `YYYY-MM` month filter into the Asia/Dhaka month range (report.service semantics). */
export const expenseMonthRange = (month) => {
  if (typeof month !== 'string' || !MONTH_PATTERN.test(month)) {
    throw new ValidationError('month must be in YYYY-MM format.', 'INVALID_MONTH');
  }
  const [year, mon] = month.split('-').map(Number);
  return dhakaMonthRange(new Date(Date.UTC(year, mon - 1, 15)));
};

/**
 * List expenses (tenant-scoped, newest first, paginated). Filters: `status`,
 * `categoryId`, `month` (`YYYY-MM`, Asia/Dhaka), or an explicit `from`/`to`
 * date range. `totalAmountPoisha` sums the WHOLE filtered set (all pages),
 * counting only rows in the filtered statuses.
 */
export const listExpenses = async ({
  businessId, status, categoryId, month, from, to, page = 1, limit = 50, session,
} = {}) => {
  const tenantId = requireTenant(businessId);
  const filter = { businessId: tenantId };
  if (status !== undefined) {
    if (status !== 'posted' && status !== 'voided') throw new ValidationError('status must be posted or voided.', 'INVALID_STATUS');
    filter.status = status;
  }
  if (categoryId !== undefined && categoryId !== null && categoryId !== '') {
    filter.categoryId = requireObjectId(categoryId, 'expense category id');
  }
  if (month !== undefined && month !== null && month !== '') {
    const range = expenseMonthRange(month);
    filter.expenseDate = { $gte: range.start, $lt: range.end };
  } else if (from !== undefined || to !== undefined) {
    const fromDate = from ? new Date(from) : null;
    const toDate = to ? new Date(to) : null;
    if ((fromDate && Number.isNaN(fromDate.getTime())) || (toDate && Number.isNaN(toDate.getTime()))) {
      throw new ValidationError('from and to must be valid dates.', 'INVALID_DATE_RANGE');
    }
    filter.expenseDate = {};
    if (fromDate) filter.expenseDate.$gte = fromDate;
    if (toDate) filter.expenseDate.$lt = new Date(toDate.getTime() + 1); // inclusive end, mirrors report.service
  }
  const { page: p, limit: l } = pageParams(page, limit);
  const [items, total, sumRows] = await Promise.all([
    Expense.find(filter).sort({ expenseDate: -1, createdAt: -1 }).skip((p - 1) * l).limit(l).session(session ?? null).lean(),
    Expense.countDocuments(filter).session(session ?? null),
    Expense.find(filter).select('amountPoisha').session(session ?? null).lean(),
  ]);
  let totalAmountPoisha = 0;
  for (const row of sumRows) {
    totalAmountPoisha += row.amountPoisha;
    if (!Number.isSafeInteger(totalAmountPoisha)) throw new Error('Money total exceeds the safe integer poisha range.');
  }
  return { expenses: items, page: p, limit: l, total, totalPages: Math.max(1, Math.ceil(total / l)), totalAmountPoisha };
};

export const getExpense = async (expenseId, businessId, { session } = {}) => {
  if (!mongoose.isValidObjectId(expenseId)) throw new NotFoundError('Expense not found.', 'EXPENSE_NOT_FOUND');
  const tenantId = requireTenant(businessId);
  const expense = await Expense.findOne({ _id: expenseId, businessId: tenantId }).session(session ?? null).lean();
  if (!expense) throw new NotFoundError('Expense not found.', 'EXPENSE_NOT_FOUND'); // cross-business => not-found
  return expense;
};

/**
 * Void an expense (the ONLY correction path; the row is never deleted or
 * edited). Sets `status: 'voided'` + audit fields; voided expenses are
 * excluded from dashboard/report totals. Voiding twice is a conflict.
 */
export const voidExpense = async ({ businessId, actorId, expenseId, reason, session: providedSession } = {}) => {
  const tenantId = requireTenant(businessId);
  await requireActiveBusiness(tenantId, providedSession ?? null);
  const actor = await requireActor(actorId, tenantId, providedSession ?? null);
  const id = requireObjectId(expenseId, 'expense id');
  const expense = await Expense.findOne({ _id: id, businessId: tenantId }).session(providedSession ?? null);
  if (!expense) throw new NotFoundError('Expense not found.', 'EXPENSE_NOT_FOUND'); // cross-business => not-found
  if (expense.status === 'voided') throw new ConflictError('Expense is already voided.', 'EXPENSE_ALREADY_VOIDED');
  expense.status = 'voided';
  expense.voidedAt = new Date();
  expense.voidedBy = actor;
  expense.voidReason = optionalString(reason, 'reason', 500);
  await expense.save();
  return expense;
};
