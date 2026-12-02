import Subscription from '../../src/modules/subscription.model.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// HTTP-level suites build tenants straight from the models, bypassing
// the sign-up flow that normally auto-creates the trial subscription.
// Since subscription enforcement shipped, a business with NO
// subscription row is locked (never fail open) — so these fixtures
// seed the same live trial the real flow would have created.
export const seedTrialSubscription = async (businessId, days = 30) => {
  const now = new Date();
  const end = new Date(now.getTime() + days * DAY_MS);
  return Subscription.create({
    businessId,
    status: 'trial',
    trialEndsAt: end,
    currentPeriodStart: now,
    currentPeriodEnd: end,
  });
};
