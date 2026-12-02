import mongoose from 'mongoose';

const isPositivePoisha = (value) => Number.isSafeInteger(value) && value >= 1;
const isValidMonths = (value) => Number.isSafeInteger(value) && value >= 1 && value <= 36;

/**
 * One subscription payment attempt (append-only financial record).
 *
 * Created `pending` at checkout with a server-generated `transactionId`
 * (also sent to the gateway as metadata, so the gateway's IPN can be
 * matched back without trusting the IPN body). A payment is completed
 * ONLY after the gateway's verify-payment API confirms it server-side,
 * or immediately for `method: 'manual'` rows written by a platform
 * super-admin (offline bKash payment extended by hand). Rows are never
 * edited in place except for the one-way status transition
 * pending -> completed/failed/cancelled, and never hard-deleted.
 * All money is integer poisha, priced from the server-side plan config —
 * never from client input.
 *
 * Manual wallet payments (bKash/Nagad/Rocket sent to the owner's number)
 * enter as CLAIMS: the dealer submits the wallet transaction id (`trxId`)
 * and the number they sent from (`senderNumber`) with `claimStatus`
 * 'pending'; a platform super-admin approves (payment completes and the
 * subscription extends) or rejects (payment fails, nothing extends).
 * `trxId` carries a partial unique index so one wallet transaction can
 * never be claimed twice, across any business.
 */
const subscriptionPaymentSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
      immutable: true,
    },
    // Our own id for this payment attempt; unique across the platform.
    transactionId: { type: String, required: true, trim: true, maxlength: 80, immutable: true },
    // UddoktaPay's invoice id, learned from the IPN/verify round-trip.
    gatewayInvoiceId: { type: String, trim: true, maxlength: 120 },
    // Gateway-reported method (bKash/Nagad/Rocket/...), from verify-payment.
    gatewayMethod: { type: String, trim: true, maxlength: 60 },
    months: {
      type: Number,
      required: true,
      validate: {
        validator: isValidMonths,
        message: 'Subscription months must be a whole number between 1 and 36.',
      },
      immutable: true,
    },
    amountPoisha: {
      type: Number,
      required: true,
      validate: {
        validator: isPositivePoisha,
        message: 'Subscription amount must be a positive whole number of poisha.',
      },
      immutable: true,
    },
    status: {
      type: String,
      enum: ['pending', 'completed', 'failed', 'cancelled'],
      default: 'pending',
      required: true,
    },
    method: {
      type: String,
      enum: ['uddoktapay', 'manual', 'bkash', 'nagad', 'rocket'],
      default: 'uddoktapay',
      required: true,
      immutable: true,
    },
    // Free-text note; used by super-admin manual extensions.
    note: { type: String, trim: true, maxlength: 500, immutable: true },
    // --- Manual-payment claim fields (dealer-submitted wallet payments) ---
    // The name of the person who sent the wallet payment, as reported by
    // the dealer — the first thing the reviewing admin matches against
    // the wallet's own sender name. Required on claim submission.
    payerName: { type: String, trim: true, maxlength: 80, immutable: true },
    // The wallet's own transaction id, stored uppercase-normalized. Unique
    // across the platform (partial index below) so it can be claimed once.
    trxId: { type: String, trim: true, uppercase: true, maxlength: 20, immutable: true },
    // The wallet number the dealer sent the money from (01XXXXXXXXX).
    senderNumber: { type: String, trim: true, maxlength: 32, immutable: true },
    // Claim lifecycle: 'none' for gateway/manual rows, otherwise
    // pending -> approved/rejected by a platform super-admin.
    claimStatus: {
      type: String,
      enum: ['none', 'pending', 'approved', 'rejected'],
      default: 'none',
      required: true,
    },
    reviewedAt: { type: Date },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // Free-text note from the reviewing super-admin (e.g. reject reason).
    reviewNote: { type: String, trim: true, maxlength: 500 },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
    },
    completedAt: { type: Date },
  },
  { timestamps: true },
);

subscriptionPaymentSchema.index({ transactionId: 1 }, { unique: true });
subscriptionPaymentSchema.index({ businessId: 1, createdAt: -1 });
subscriptionPaymentSchema.index(
  { gatewayInvoiceId: 1 },
  { unique: true, partialFilterExpression: { gatewayInvoiceId: { $exists: true, $type: 'string' } } },
);
// One wallet transaction id can be claimed exactly once, platform-wide.
// Partial: gateway/manual rows carry no trxId and never collide.
subscriptionPaymentSchema.index(
  { trxId: 1 },
  { unique: true, partialFilterExpression: { trxId: { $exists: true, $type: 'string' } } },
);
subscriptionPaymentSchema.index({ claimStatus: 1, createdAt: -1 });

// Financial history is never hard-deleted (mirrors Expense/Payment guards).
subscriptionPaymentSchema.pre('deleteOne', { document: true, query: false }, function preventDocumentDelete() {
  throw new Error('Subscription payment records cannot be deleted.');
});
subscriptionPaymentSchema.pre(
  ['deleteOne', 'deleteMany', 'findOneAndDelete'],
  function preventSubscriptionPaymentDelete() {
    throw new Error('Subscription payment records cannot be deleted.');
  },
);

const SubscriptionPayment = mongoose.models.SubscriptionPayment
  || mongoose.model('SubscriptionPayment', subscriptionPaymentSchema);

export default SubscriptionPayment;
