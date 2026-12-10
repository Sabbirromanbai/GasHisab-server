/**
 * Opening due (আগের বাকি): money a customer already owed BEFORE the dealer
 * started using GasHisab. It is stored once on the customer
 * (`Customer.openingDuePoisha`, set at creation) and paid down through the
 * append-only Payment ledger (`sourceType: 'opening_due'`, no sale), so the
 * remaining balance is always derived — never a cached number that can drift:
 *
 *   remaining = openingDuePoisha − sum(opening_due payments)
 *
 * Every due surface (customer due, dashboard, customer-due report, due
 * reminders) adds this remaining amount on top of Sale.dueAmount.
 */
import Customer from './customer.model.js';
import Payment from './payment.model.js';

/**
 * Remaining opening due per customer for one business.
 * Returns a Map: customerId(string) -> { customer, openingDuePoisha,
 * openingDuePaidPoisha, openingDueRemainingPoisha } for customers whose
 * opening due is not fully paid. `customerIds` optionally limits the lookup.
 */
export const openingDueByCustomer = async (businessId, { customerIds, session } = {}) => {
  const filter = { businessId, openingDuePoisha: { $gt: 0 } };
  if (customerIds) {
    if (customerIds.length === 0) return new Map();
    filter._id = { $in: customerIds };
  }
  const customers = await Customer.find(filter)
    .select('name phone mobile status openingDuePoisha createdAt')
    .session(session ?? null).lean();
  if (customers.length === 0) return new Map();

  const payments = await Payment.find({
    businessId,
    sourceType: 'opening_due',
    customerId: { $in: customers.map((c) => c._id) },
  }).select('customerId amount').session(session ?? null).lean();
  const paidByCustomer = new Map();
  for (const payment of payments) {
    const key = String(payment.customerId);
    paidByCustomer.set(key, (paidByCustomer.get(key) ?? 0) + payment.amount);
  }

  const result = new Map();
  for (const customer of customers) {
    const openingDuePoisha = customer.openingDuePoisha ?? 0;
    const openingDuePaidPoisha = paidByCustomer.get(String(customer._id)) ?? 0;
    const openingDueRemainingPoisha = Math.max(0, openingDuePoisha - openingDuePaidPoisha);
    if (openingDueRemainingPoisha <= 0) continue;
    result.set(String(customer._id), {
      customer, openingDuePoisha, openingDuePaidPoisha, openingDueRemainingPoisha,
    });
  }
  return result;
};
