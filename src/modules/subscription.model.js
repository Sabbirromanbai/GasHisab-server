import mongoose from 'mongoose';

/**
 * SaaS subscription for one business (exactly one row per business).
 *
 * Lifecycle:
 *   - Created together with the business (same transaction) in `trial`:
 *     the owner's pricing model gives every new business its FIRST MONTH
 *     FREE, so the trial period IS the first month — one calendar month
 *     (Asia/Dhaka) from creation.
 *   - A completed payment flips the row to `active` and extends
 *     `currentPeriodEnd` by the purchased months.
 *   - `expired` is computed lazily on read (see subscription.service
 *     `getSubscription`): a stored `trial`/`active` whose period end has
 *     passed reads as `expired` and is persisted as such.
 *
 * This row is billing state, not a financial record: it is never
 * hard-deleted (delete guards below), and the money trail itself lives in
 * SubscriptionPayment (append-only).
 */
const subscriptionSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
      immutable: true, // a subscription can never move tenant
    },
    status: {
      type: String,
      enum: ['trial', 'active', 'expired'],
      default: 'trial',
      required: true,
    },
    // End of the free first month. Kept after activation as history.
    trialEndsAt: { type: Date, required: true },
    currentPeriodStart: { type: Date, required: true },
    currentPeriodEnd: { type: Date, required: true },
  },
  { timestamps: true },
);

// One subscription per business, enforced atomically.
subscriptionSchema.index({ businessId: 1 }, { unique: true });

subscriptionSchema.pre('deleteOne', { document: true, query: false }, function preventDocumentDelete() {
  throw new Error('Subscription records cannot be deleted.');
});
subscriptionSchema.pre(
  ['deleteOne', 'deleteMany', 'findOneAndDelete'],
  function preventSubscriptionDelete() {
    throw new Error('Subscription records cannot be deleted.');
  },
);

const Subscription = mongoose.models.Subscription || mongoose.model('Subscription', subscriptionSchema);

export default Subscription;
