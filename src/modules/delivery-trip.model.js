import mongoose from 'mongoose';

const isPoisha = (value) => Number.isSafeInteger(value) && value >= 0;
const qty = (extra = {}) => ({
  type: Number,
  default: 0,
  min: 0,
  validate: { validator: Number.isSafeInteger, message: 'Quantity must be a non-negative whole number.' },
  ...extra,
});

/**
 * Van Load / Delivery Trip (ভ্যান হিসাব).
 *
 * One trip = salesman/driver loads N full cylinders, goes out selling,
 * returns with remaining full + collected empties + cash. Loading deducts
 * fullQty (godown -> van); closing returns full + empties to stock.
 * sold = loaded - returnedFull. Expected empties = sold (exchange);
 * any difference is stored + highlighted, never hidden.
 */
const tripItemSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productLabel: { type: String, trim: true, maxlength: 160 },
    loadedQty: qty({ required: true, min: 1 }),
    returnedFullQty: qty(),
    emptyReturnedQty: qty(),
    soldQty: qty(),
    // Snapshot at load time so later price edits never rewrite a trip.
    unitSellingPricePoisha: { type: Number, default: 0, min: 0, validate: { validator: isPoisha } },
  },
  { _id: true },
);

const deliveryTripSchema = new mongoose.Schema(
  {
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, immutable: true },
    // Who took the van out. staffUserId links a login staff member when
    // known; driverName always carries the human name (free name allowed
    // for a driver without a login).
    staffUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    driverName: { type: String, required: true, trim: true, maxlength: 120 },
    items: { type: [tripItemSchema], required: true, validate: { validator: (v) => Array.isArray(v) && v.length > 0, message: 'A trip needs at least one loaded product.' } },
    status: { type: String, enum: ['open', 'closed', 'cancelled'], default: 'open', required: true },
    openedAt: { type: Date, default: Date.now, required: true },
    closedAt: { type: Date },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    note: { type: String, trim: true, maxlength: 500 },
    // Close-time hisab (poisha). expected = sold x snapshot price.
    // Trip খরচ lines (van ভাড়া/তেল, খাবার, অন্যান্য) — also posted to
    // main Expenses under category "ভ্যান খরচ" on close.
    expenses: {
      type: [new mongoose.Schema({
        kind: { type: String, enum: ['transport', 'food', 'other'], required: true },
        amountPoisha: { type: Number, required: true, min: 0, validate: { validator: isPoisha } },
        note: { type: String, trim: true, maxlength: 200 },
      }, { _id: false })],
      default: [],
    },
    totalExpensePoisha: { type: Number, default: 0, min: 0, validate: { validator: isPoisha } },
    // Dealer's explicit choice on close: post খরচ to main Expenses?
    // Default false — never auto-added (Sabbir, 2026-12-10).
    expensePostedToMain: { type: Boolean, default: false },
    // expectedAmount - dueGiven - totalExpense = জমা দেওয়ার টাকা.
    expectedDepositPoisha: { type: Number, default: 0, validate: { validator: Number.isSafeInteger } },
    cashCollectedPoisha: { type: Number, default: 0, min: 0, validate: { validator: isPoisha } },
    dueGivenPoisha: { type: Number, default: 0, min: 0, validate: { validator: isPoisha } },
    expectedAmountPoisha: { type: Number, default: 0, min: 0, validate: { validator: isPoisha } },
    // cashCollected - expectedDeposit (= cash + due + খরচ - expected).
    // Negative = টাকা কম, positive = বেশি.
    cashDifferencePoisha: { type: Number, default: 0, validate: { validator: Number.isSafeInteger } },
    // emptyReturned - sold. Negative = খালি কম ফেরত.
    emptyDifferenceQty: { type: Number, default: 0, validate: { validator: Number.isSafeInteger } },
    idempotencyKey: { type: String, trim: true, maxlength: 120 },
    closeIdempotencyKey: { type: String, trim: true, maxlength: 120 },
  },
  { timestamps: true },
);

deliveryTripSchema.index({ businessId: 1, openedAt: -1 });
deliveryTripSchema.index({ businessId: 1, status: 1, openedAt: -1 });
deliveryTripSchema.index({ businessId: 1, staffUserId: 1, openedAt: -1 });
deliveryTripSchema.index(
  { businessId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true, $type: 'string' } } },
);

const DeliveryTrip = mongoose.models.DeliveryTrip || mongoose.model('DeliveryTrip', deliveryTripSchema);

export default DeliveryTrip;
