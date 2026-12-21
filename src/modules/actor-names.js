/**
 * Resolve actor display names for sale/payment rows.
 *
 * Sales record `createdBy` and payments record `receivedBy` (user ids).
 * Dealers read names, not ids — "কে বিক্রি করেছে / কে টাকা নিয়েছে" — so
 * read responses carry `soldByName` / `receivedByName` beside the ids.
 * One batched user lookup per response; unknown/deleted users read as
 * `null` (never invented). Rows are lean objects; returns new objects.
 */
import User from './user.model.js';

const nameMapFor = async (ids, session) => {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (unique.length === 0) return new Map();
  const users = await User.find({ _id: { $in: unique } })
    .select('name')
    .session(session ?? null)
    .lean();
  return new Map(users.map((user) => [String(user._id), user.name]));
};

/** Add `soldByName` (creator's name) to lean sale rows. */
export const withSoldByName = async (sales, session) => {
  const names = await nameMapFor(sales.map((sale) => sale.createdBy), session);
  return sales.map((sale) => ({
    ...sale,
    soldByName: sale.createdBy ? (names.get(String(sale.createdBy)) ?? null) : null,
  }));
};

/** Add `receivedByName` (collector's name) to lean payment rows. */
export const withReceivedByName = async (payments, session) => {
  const names = await nameMapFor(payments.map((payment) => payment.receivedBy), session);
  return payments.map((payment) => ({
    ...payment,
    receivedByName: payment.receivedBy ? (names.get(String(payment.receivedBy)) ?? null) : null,
  }));
};

/** Add `createdByName` (actor's name) to lean rows with createdBy. */
export const withCreatedByName = async (rows, session) => {
  const names = await nameMapFor(rows.map((row) => row.createdBy), session);
  return rows.map((row) => ({ ...row, createdByName: row.createdBy ? (names.get(String(row.createdBy)) ?? null) : null }));
};
