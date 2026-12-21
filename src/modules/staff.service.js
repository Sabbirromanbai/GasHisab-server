/**
 * Staff (salesman) accounts — owner-managed logins for shop staff.
 *
 * The dealer (business owner) creates a staff account with a name, email
 * and a password THE DEALER sets; the salesman then signs in with that
 * email + password like any user. Staff role permissions live in the
 * route layer (`withTenant` role lists); this module only manages the
 * accounts and reports their sales/collection activity.
 *
 * Why direct inserts instead of `auth.api.signUpEmail`:
 * public sign-up is env-gated (`AUTH_SIGNUP_ENABLED`, default OFF) and
 * Better Auth refuses server-side signUpEmail too when it is off — but
 * staff creation must work regardless. So we write exactly the two
 * documents Better Auth sign-up writes, in ONE transaction with the
 * membership (no orphan user without a business, ever):
 *   1. `users`   — name/email/status/platformRole (+ optional phone)
 *   2. `account` — providerId 'credential', accountId = user id string,
 *                  password = Better Auth's own `hashPassword` output
 *                  (same scrypt format sign-in verifies).
 * `emailVerified: false` matches normal sign-up; no verification step
 * blocks sign-in in this app (Better Auth email verification is off).
 *
 * "Today" for staff numbers = the Asia/Dhaka calendar day, counted by
 * `createdAt` (when the staff member actually recorded the sale /
 * collection), NOT the dealer-entered `saleDate`/`paidAt`, which can be
 * backdated. Cancelled sales never count.
 */
import mongoose from 'mongoose';
import { hashPassword } from 'better-auth/crypto';
import BusinessMember from './business-member.model.js';
import Customer from './customer.model.js';
import Payment from './payment.model.js';
import Sale from './sale.model.js';
import User from './user.model.js';
import { assertActiveOwner } from './business.service.js';
import { dhakaDayRange, summariseMonthlySales } from './report.service.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import { inTransaction, requireObjectId } from '../kernel/index.js';

// Same policy as Better Auth email+password config (src/config/auth.js):
// minPasswordLength 12, maxPasswordLength 128. Dealer-set staff
// passwords follow the identical rule as public sign-up.
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 128;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const validatePassword = (password) => {
  if (typeof password !== 'string'
    || password.length < MIN_PASSWORD_LENGTH
    || password.length > MAX_PASSWORD_LENGTH) {
    throw new ValidationError(
      `Password কমপক্ষে ${MIN_PASSWORD_LENGTH} অক্ষরের হতে হবে।`,
      'INVALID_PASSWORD',
    );
  }
  return password;
};

const staffEmailExists = () => new ConflictError(
  'এই email দিয়ে আগেই account আছে। অন্য email ব্যবহার করুন।',
  'STAFF_EMAIL_EXISTS',
);

/**
 * Create a staff account + active staff membership. Owner-only
 * (re-checked inside the transaction). Unlimited staff — no plan check.
 */
export const createStaffAccount = async ({ businessId, actorId, name, email, password, phone } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const actorUserId = requireObjectId(actorId, 'user id');

  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedName || trimmedName.length > 120) {
    throw new ValidationError('Staff-এর নাম দিন (সর্বোচ্চ 120 অক্ষর)।', 'INVALID_NAME');
  }
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!EMAIL_PATTERN.test(normalizedEmail) || normalizedEmail.length > 254) {
    throw new ValidationError('সঠিক email দিন।', 'INVALID_EMAIL');
  }
  validatePassword(password);
  let trimmedPhone;
  if (phone !== undefined && phone !== null && phone !== '') {
    if (typeof phone !== 'string' || phone.trim().length > 20) {
      throw new ValidationError('সঠিক phone number দিন।', 'INVALID_PHONE');
    }
    trimmedPhone = phone.trim();
  }

  // Hash BEFORE the transaction: scrypt is deliberately slow and must
  // not hold a transaction (and its locks) open.
  const passwordHash = await hashPassword(password);

  try {
    return await inTransaction(async (session) => {
      await assertActiveOwner(session, tenantId, actorUserId);

      const existing = await User.findOne({ email: normalizedEmail })
        .select('_id').session(session).lean();
      if (existing) throw staffEmailExists();

      const [user] = await User.create([{
        name: trimmedName,
        email: normalizedEmail,
        emailVerified: false,
        status: 'active',
        platformRole: 'none',
        ...(trimmedPhone ? { phone: trimmedPhone } : {}),
      }], { session, ordered: true });

      // The credential account Better Auth sign-in looks up. Field shape
      // mirrors a real sign-up document exactly (see module header).
      const now = new Date();
      await mongoose.connection.db.collection('account').insertOne({
        _id: new mongoose.Types.ObjectId(),
        accountId: String(user._id),
        providerId: 'credential',
        userId: user._id,
        password: passwordHash,
        createdAt: now,
        updatedAt: now,
      }, { session });

      const [membership] = await BusinessMember.create([{
        businessId: tenantId,
        userId: user._id,
        role: 'staff',
        status: 'active',
      }], { session, ordered: true });

      return {
        userId: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone ?? null,
        role: 'staff',
        status: membership.status,
        createdAt: membership.createdAt,
      };
    });
  } catch (error) {
    // Lost a race against the unique email index — same clear answer.
    if (error?.code === 11000) throw staffEmailExists();
    throw error;
  }
};

/** Today's (Dhaka, by createdAt) sales + collections for a set of users. */
const todayTotalsByUser = async (tenantId, userIds) => {
  const totals = new Map(userIds.map((id) => [String(id), {
    todaySalesCount: 0,
    todaySalesAmountPoisha: 0,
    todayCollectedPoisha: 0,
  }]));
  if (userIds.length === 0) return totals;
  const day = dhakaDayRange(new Date());
  const window = { $gte: day.start, $lt: day.end };
  const [sales, payments] = await Promise.all([
    Sale.find({
      businessId: tenantId,
      createdBy: { $in: userIds },
      status: { $ne: 'cancelled' },
      createdAt: window,
    }).select('createdBy total').lean(),
    Payment.find({
      businessId: tenantId,
      receivedBy: { $in: userIds },
      createdAt: window,
    }).select('receivedBy amount').lean(),
  ]);
  for (const sale of sales) {
    const entry = totals.get(String(sale.createdBy));
    if (!entry) continue;
    entry.todaySalesCount += 1;
    entry.todaySalesAmountPoisha += sale.total;
  }
  for (const payment of payments) {
    const entry = totals.get(String(payment.receivedBy));
    if (entry) entry.todayCollectedPoisha += payment.amount;
  }
  return totals;
};

/**
 * Staff list for the owner: identity + status + today's numbers.
 * Suspended staff stay listed (status shows it) so the owner can
 * reactivate or remove them.
 */
export const listStaff = async ({ businessId } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const memberships = await BusinessMember.find({ businessId: tenantId, role: 'staff' })
    .sort({ createdAt: 1 })
    .lean();
  if (memberships.length === 0) return [];
  const userIds = memberships.map((m) => m.userId);
  const [users, totals] = await Promise.all([
    User.find({ _id: { $in: userIds } }).select('name email phone').lean(),
    todayTotalsByUser(tenantId, userIds),
  ]);
  const userById = new Map(users.map((user) => [String(user._id), user]));
  return memberships.map((membership) => {
    const user = userById.get(String(membership.userId));
    return {
      userId: membership.userId,
      name: user?.name ?? null,
      email: user?.email ?? null,
      phone: user?.phone ?? null,
      status: membership.status,
      createdAt: membership.createdAt,
      ...totals.get(String(membership.userId)),
    };
  });
};

/**
 * Owner resets a staff member's password. Updates the credential hash
 * and deletes the staff member's sessions, so every device signed in
 * with the old password is signed out immediately.
 *
 * SECURITY: the credential is GLOBAL (one login for every business the
 * person belongs to), and any user — staff included — can create their
 * own business and become its owner. Resetting here therefore hands the
 * employer a working login to EVERYTHING that account can reach, not
 * just this shop. So the reset is only allowed while this business is
 * the account's ONLY membership (any role, suspended included — a
 * suspended membership can be reactivated later) and the account holds
 * no platform role. A staff member who also owns/admins/works at
 * another business must recover their password outside this endpoint
 * (support), never through an employer.
 */
export const resetStaffPassword = async ({ businessId, actorId, userId, password } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const actorUserId = requireObjectId(actorId, 'user id');
  const staffUserId = requireObjectId(userId, 'user id');
  validatePassword(password);
  const passwordHash = await hashPassword(password);

  return inTransaction(async (session) => {
    await assertActiveOwner(session, tenantId, actorUserId);
    // Only a staff member of THIS business can be reset here — never an
    // owner/admin, never another tenant's user.
    const membership = await BusinessMember.findOne({
      businessId: tenantId, userId: staffUserId, role: 'staff',
    }).select('_id').session(session).lean();
    if (!membership) throw new NotFoundError('Staff পাওয়া যায়নি।', 'STAFF_NOT_FOUND');

    // Serialize against a concurrent createBusiness by this same user:
    // both transactions write the target's User document, so MongoDB
    // raises a write conflict on one of them and withTransaction
    // retries it against a fresh snapshot — the retried reset then
    // sees the new owner membership below and is blocked. Without
    // this shared write the two could commit side by side (write
    // skew) and the employer would hold the password of a brand-new
    // business owner.
    const touched = await User.updateOne(
      { _id: staffUserId },
      { $set: { updatedAt: new Date() } },
      { session },
    );
    if (touched.matchedCount !== 1) {
      throw new NotFoundError('Staff পাওয়া যায়নি।', 'STAFF_NOT_FOUND');
    }

    // Sequential: parallel operations on one session are not allowed.
    const target = await User.findOne({ _id: staffUserId })
      .select('platformRole').session(session).lean();
    const otherMembership = await BusinessMember.findOne({
      userId: staffUserId, businessId: { $ne: tenantId },
    }).select('_id').session(session).lean();
    if (!target || target.platformRole !== 'none' || otherMembership) {
      throw new ForbiddenError(
        'নিরাপত্তার জন্য এই staff-এর password এখান থেকে বদলানো যাবে না। Support-এ যোগাযোগ করুন।',
        'STAFF_PASSWORD_RESET_BLOCKED',
      );
    }

    const db = mongoose.connection.db;
    const updated = await db.collection('account').updateOne(
      { userId: staffUserId, providerId: 'credential' },
      { $set: { password: passwordHash, updatedAt: new Date() } },
      { session },
    );
    if (updated.matchedCount !== 1) {
      throw new NotFoundError('Staff-এর login account পাওয়া যায়নি।', 'STAFF_NOT_FOUND');
    }
    await db.collection('session').deleteMany({ userId: staffUserId }, { session });
    return { reset: true, userId: staffUserId };
  });
};

/**
 * Recent staff activity for the owner: latest ~50 sales + due
 * collections by staff members (newest first). Optional `userId`
 * narrows to one staff member.
 */
export const listStaffActivity = async ({ businessId, userId, limit = 50 } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const memberships = await BusinessMember.find({ businessId: tenantId, role: 'staff' })
    .select('userId').lean();
  let staffIds = memberships.map((m) => m.userId);
  if (userId !== undefined && userId !== null && userId !== '') {
    const only = requireObjectId(userId, 'user id');
    staffIds = staffIds.filter((id) => String(id) === String(only));
  }
  if (staffIds.length === 0) return [];
  const cappedLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50;

  const [sales, payments, users] = await Promise.all([
    Sale.find({
      businessId: tenantId,
      createdBy: { $in: staffIds },
      status: { $ne: 'cancelled' },
    }).sort({ createdAt: -1 }).limit(cappedLimit)
      .select('createdBy customerId invoiceNumber total createdAt').lean(),
    Payment.find({
      businessId: tenantId,
      receivedBy: { $in: staffIds },
    }).sort({ createdAt: -1 }).limit(cappedLimit)
      .select('receivedBy customerId saleId amount sourceType createdAt').lean(),
    User.find({ _id: { $in: staffIds } }).select('name').lean(),
  ]);
  const staffNameById = new Map(users.map((user) => [String(user._id), user.name]));

  // Customer names + invoice numbers for the merged rows (batched).
  const customerIds = [...sales, ...payments].map((row) => row.customerId).filter(Boolean);
  const paymentSaleIds = payments.map((row) => row.saleId).filter(Boolean);
  const [customers, paymentSales] = await Promise.all([
    customerIds.length
      ? Customer.find({ businessId: tenantId, _id: { $in: customerIds } }).select('name').lean()
      : [],
    paymentSaleIds.length
      ? Sale.find({ businessId: tenantId, _id: { $in: paymentSaleIds } }).select('invoiceNumber').lean()
      : [],
  ]);
  const customerNameById = new Map(customers.map((c) => [String(c._id), c.name]));
  const invoiceBySaleId = new Map(paymentSales.map((s) => [String(s._id), s.invoiceNumber]));

  const activity = [
    ...sales.map((sale) => ({
      id: sale._id,
      type: 'sale',
      userId: sale.createdBy,
      staffName: staffNameById.get(String(sale.createdBy)) ?? null,
      amountPoisha: sale.total,
      customerName: sale.customerId ? (customerNameById.get(String(sale.customerId)) ?? null) : null,
      invoiceNumber: sale.invoiceNumber,
      createdAt: sale.createdAt,
    })),
    ...payments.map((payment) => ({
      id: payment._id,
      type: 'collection',
      userId: payment.receivedBy,
      staffName: staffNameById.get(String(payment.receivedBy)) ?? null,
      amountPoisha: payment.amount,
      customerName: payment.customerId ? (customerNameById.get(String(payment.customerId)) ?? null) : null,
      invoiceNumber: payment.saleId ? (invoiceBySaleId.get(String(payment.saleId)) ?? null) : null,
      createdAt: payment.createdAt,
    })),
  ];
  activity.sort((a, b) => b.createdAt - a.createdAt);
  return activity.slice(0, cappedLimit);
};

/** The caller's own today numbers (any member — staff home screen). */
export const getMyToday = async ({ businessId, userId } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const ownId = requireObjectId(userId, 'user id');
  const totals = await todayTotalsByUser(tenantId, [ownId]);
  return { userId: ownId, ...totals.get(String(ownId)) };
};

/**
 * One staff member's full-month daily hisab (owner): every calendar
 * day of the Dhaka month with sales count, sales taka and collections,
 * plus the month total. `month` is "YYYY-MM"; omitted = current Dhaka
 * month. Counted by createdAt like the today numbers, cancelled sales
 * excluded. Only a staff member of THIS business answers — anyone else
 * is STAFF_NOT_FOUND, never another tenant's numbers.
 */
export const getStaffMonthly = async ({ businessId, userId, month } = {}) => {
  const tenantId = requireObjectId(businessId, 'business id');
  const staffUserId = requireObjectId(userId, 'user id');

  let year;
  let monthIndex;
  if (month === undefined || month === null || month === '') {
    const shifted = new Date(Date.now() + 6 * 60 * 60 * 1000);
    year = shifted.getUTCFullYear();
    monthIndex = shifted.getUTCMonth();
  } else {
    const match = typeof month === 'string' ? /^(\d{4})-(\d{2})$/.exec(month.trim()) : null;
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) {
      throw new ValidationError('Month YYYY-MM আকারে দিন।', 'INVALID_MONTH');
    }
    year = Number(match[1]);
    monthIndex = Number(match[2]) - 1;
  }
  const offsetMs = 6 * 60 * 60 * 1000;
  const start = new Date(Date.UTC(year, monthIndex, 1) - offsetMs);
  const end = new Date(Date.UTC(year, monthIndex + 1, 1) - offsetMs);
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

  const membership = await BusinessMember.findOne({
    businessId: tenantId, userId: staffUserId, role: 'staff',
  }).select('_id').lean();
  if (!membership) throw new NotFoundError('Staff পাওয়া যায়নি।', 'STAFF_NOT_FOUND');

  const window = { $gte: start, $lt: end };
  const [sales, payments] = await Promise.all([
    Sale.find({
      businessId: tenantId,
      createdBy: staffUserId,
      status: { $ne: 'cancelled' },
      createdAt: window,
    }).select('total createdAt items').lean(),
    Payment.find({
      businessId: tenantId,
      receivedBy: staffUserId,
      createdAt: window,
    }).select('amount createdAt').lean(),
  ]);

  const days = Array.from({ length: daysInMonth }, (_, i) => ({
    date: `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(i + 1).padStart(2, '0')}`,
    day: i + 1,
    salesCount: 0,
    salesAmountPoisha: 0,
    collectedPoisha: 0,
    cylinderQty: 0,
    emptyReturnedQty: 0,
  }));
  const dayOf = (instant) => new Date(new Date(instant).getTime() + offsetMs).getUTCDate();
  for (const sale of sales) {
    const entry = days[dayOf(sale.createdAt) - 1];
    if (!entry) continue;
    entry.salesCount += 1;
    entry.salesAmountPoisha += sale.total;
    for (const item of sale.items ?? []) {
      if (item.kind === 'accessory') continue;
      entry.cylinderQty += item.quantity ?? 0;
      entry.emptyReturnedQty += item.returnedEmptyQty ?? 0;
    }
  }
  for (const payment of payments) {
    const entry = days[dayOf(payment.createdAt) - 1];
    if (entry) entry.collectedPoisha += payment.amount;
  }
  const totals = days.reduce((sum, day) => ({
    salesCount: sum.salesCount + day.salesCount,
    salesAmountPoisha: sum.salesAmountPoisha + day.salesAmountPoisha,
    collectedPoisha: sum.collectedPoisha + day.collectedPoisha,
  }), { salesCount: 0, salesAmountPoisha: 0, collectedPoisha: 0 });

  // Cylinder + brand breakdown of the same month (কোন ব্র্যান্ড কয়টা).
  const summary = summariseMonthlySales(sales);

  return {
    userId: staffUserId,
    month: `${year}-${String(monthIndex + 1).padStart(2, '0')}`,
    days,
    brands: summary.brands,
    totals: {
      ...totals,
      cylinderQty: summary.totals.cylinderQty,
      fullRefillQty: summary.totals.fullRefillQty,
      newCylinderQty: summary.totals.newCylinderQty,
      emptyReturnedQty: summary.totals.emptyReturnedQty,
      accessoryQty: summary.totals.accessoryQty,
    },
  };
};
