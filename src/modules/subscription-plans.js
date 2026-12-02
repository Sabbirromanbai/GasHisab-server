/**
 * Subscription pricing — the server-side source of truth (owner's final
 * model, 2026-12-02). One single plan; the dealer never sees tiers and the
 * server never trusts a client-supplied amount:
 *
 *   1 month  -> ৳499   (49900 poisha)
 *   6 months -> ৳2,695 (269500 poisha, 10% off)
 *   12 months -> ৳4,790 (479000 poisha, 20% off)
 *
 * The FIRST MONTH IS FREE for every new business — that is modelled as the
 * subscription `trial` period (see subscription.service), not as a plan.
 */
export const MONTHLY_PRICE_POISHA = 49900;

export const SUBSCRIPTION_PLANS = Object.freeze({
  1: Object.freeze({ months: 1, amountPoisha: 49900 }),
  6: Object.freeze({ months: 6, amountPoisha: 269500 }),
  12: Object.freeze({ months: 12, amountPoisha: 479000 }),
});

/** Plan for an exact checkout duration, or undefined for anything else. */
export const getSubscriptionPlan = (months) => SUBSCRIPTION_PLANS[months];

/**
 * Price for a manual (super-admin) extension of an arbitrary month count:
 * plan price when the count matches a plan, otherwise plain per-month.
 */
export const priceForMonths = (months) =>
  SUBSCRIPTION_PLANS[months]?.amountPoisha ?? months * MONTHLY_PRICE_POISHA;
