import mongoose from 'mongoose';

const paymentSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
      immutable: true,
    },
    // What this payment settles: a Sale (default, historical rows) or a
    // customer's opening due (আগের বাকি) which has no sale behind it.
    sourceType: { type: String, enum: ['sale', 'opening_due'], default: 'sale', immutable: true },
    saleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Sale',
      // Required for sale payments; an opening-due payment has no sale.
      required: function requiredForSale() { return this.sourceType !== 'opening_due'; },
      immutable: true,
    },
    paidAt: { type: Date, immutable: true }, // optional; `createdAt` remains available
    // Customer optional; when present must match sale customer. Not invented.
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      immutable: true,
    },
    // Amounts are integer poisha so payment records stay exact.
    amount: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: 'Payment amount must be a positive whole number of poisha.',
      },
    },
    method: {
      type: String,
      enum: ['cash', 'bkash', 'nagad', 'bank', 'other'],
      required: true,
    },
    reference: { type: String, trim: true, maxlength: 120, immutable: true },
    note: { type: String, trim: true, maxlength: 1000, immutable: true },
    receivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
    },
    // Payment idempotency. `requestHash` hidden. Unique per business. Append-only.
    idempotencyKey: { type: String, trim: true, maxlength: 120, immutable: true },
    requestHash: { type: String, immutable: true, select: false },
  },
  { timestamps: true },
);

// Payments are append-only: corrections should be recorded as new entries, not edits.
paymentSchema.pre('save', function preventPaymentEdits() {
  if (!this.isNew) {
    throw new Error('Payment records cannot be overwritten. Create a new payment entry.');
  }
});

paymentSchema.pre('deleteOne', { document: true, query: false }, function preventDocumentDelete() {
  throw new Error('Payment records cannot be deleted.');
});

paymentSchema.pre(
  [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'replaceOne',
    'findOneAndReplace',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete',
  ],
  function preventPaymentMutation() {
    throw new Error('Payment history is append-only. Create a new payment entry.');
  },
);

// Permit bulk inserts, but block bulk updates and deletes to preserve payment history.
paymentSchema.pre('bulkWrite', function preventBulkMutation(operations) {
  if (operations.some((operation) => !operation.insertOne)) {
    throw new Error('Bulk payment changes may only insert new payment entries.');
  }
});

paymentSchema.index({ businessId: 1, saleId: 1, createdAt: 1 });
// Partial unique on idempotency; historical rows without a key unaffected. Append-only.
paymentSchema.index({ businessId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true, $type: 'string' } } });
paymentSchema.index({ businessId: 1, customerId: 1, createdAt: -1 });
// Phase 2D: dashboard month income matches businessId + effective date;
// the paidAt branch of that $or uses this index (createdAt branch uses
// the customer/sale indexes' businessId prefix + residual filter).
paymentSchema.index({ businessId: 1, paidAt: -1 });

const Payment = mongoose.models.Payment || mongoose.model('Payment', paymentSchema);

export default Payment;
