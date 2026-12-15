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
 *   - Cancellation is the PLATFORM ADMIN's decision, never the
 *     dealer's: a dealer can only file a cancellation REQUEST
 *     (`cancelRequest.status 'pending'`, with an optional reason) —
 *     by itself it changes neither access nor status. An admin
 *     approving the request (or cancelling directly) cancels
 *     IMMEDIATELY: the row is stored `cancelled`, the period end is
 *     moved to now, and `cancelledAt` is stamped. An admin dismissing
 *     the request clears it and nothing else changes. A completed
 *     payment (manual extend / approved claim / gateway) revives a
 *     cancelled subscription back to `active`.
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
      enum: ['trial', 'active', 'expired', 'cancelled'],
      default: 'trial',
      required: true,
    },
    // End of the free first month. Kept after activation as history.
    trialEndsAt: { type: Date, required: true },
    currentPeriodStart: { type: Date, required: true },
    currentPeriodEnd: { type: Date, required: true },
    // When an admin-applied cancellation took effect.
    cancelledAt: { type: Date },
    // The dealer's cancellation REQUEST (the dealer cannot cancel
    // directly). 'pending' waits on a super-admin: approve cancels the
    // subscription immediately and the request reads 'approved';
    // dismiss clears it back to 'none' with reason/time wiped.
    cancelRequest: {
      type: new mongoose.Schema(
        {
          status: {
            type: String,
            enum: ['none', 'pending', 'approved'],
            default: 'none',
            required: true,
          },
          reason: { type: String, trim: true, maxlength: 200 },
          requestedAt: { type: Date },
        },
        { _id: false },
      ),
      default: () => ({}),
    },
  },
  { timestamps: true },
);

// One subscription per business, enforced atomically.
subscriptionSchema.index({ businessId: 1 }, { unique: true });
// Phase 2D: admin dashboard counts trial/active subscriptions by
// status + currentPeriodEnd (admin.service getAdminDashboard).
subscriptionSchema.index({ status: 1, currentPeriodEnd: 1 });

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
