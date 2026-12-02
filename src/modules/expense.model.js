import mongoose from 'mongoose';

const isPositivePoisha = (value) => Number.isSafeInteger(value) && value >= 1;

/**
 * Business expense (Phase 2 Step 8). A financial record: it is NEVER
 * hard-deleted and never edited in place. Corrections happen through
 * `status: 'voided'` (see expense.service `voidExpense`); the voided row
 * stays in history and is excluded from totals, exactly like cancelled
 * sales are excluded from reports. All money is integer poisha.
 * `category` is a name snapshot copied from the category at creation time,
 * so renaming/deactivating a category never rewrites expense history.
 */
const expenseSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
      immutable: true, // an expense can never move tenant
    },
    // Server-generated document number (`EXP-000001`), unique per business.
    expenseNumber: { type: String, required: true, trim: true, maxlength: 32, immutable: true },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ExpenseCategory',
      required: true,
      immutable: true,
    },
    // Name snapshot from the category at creation time.
    category: { type: String, required: true, trim: true, maxlength: 60, immutable: true },
    amountPoisha: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: isPositivePoisha,
        message: 'Expense amount must be a positive whole number of poisha.',
      },
      immutable: true,
    },
    // Expense date (dealer-entered); `createdAt` remains available.
    expenseDate: { type: Date, default: Date.now, immutable: true },
    method: {
      type: String,
      enum: ['cash', 'bkash', 'nagad', 'bank', 'other'], // Cash, bKash, Nagad, Bank, Others
      required: true,
      immutable: true,
    },
    reference: { type: String, trim: true, maxlength: 120, immutable: true },
    note: { type: String, trim: true, maxlength: 1000, immutable: true },
    status: {
      type: String,
      enum: ['posted', 'voided'],
      default: 'posted',
      required: true,
    },
    // Void audit trail; set once by `voidExpense`, never cleared.
    voidedAt: { type: Date },
    voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    voidReason: { type: String, trim: true, maxlength: 500 },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
    },
    // Posting idempotency. `requestHash` hidden. Unique per business. Append-once.
    idempotencyKey: { type: String, trim: true, maxlength: 120, immutable: true },
    requestHash: { type: String, immutable: true, select: false },
  },
  { timestamps: true },
);

expenseSchema.index({ businessId: 1, expenseNumber: 1 }, { unique: true });
expenseSchema.index(
  { businessId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true, $type: 'string' } } },
);
expenseSchema.index({ businessId: 1, expenseDate: -1 });
expenseSchema.index({ businessId: 1, categoryId: 1, expenseDate: -1 });
expenseSchema.index({ businessId: 1, status: 1, expenseDate: -1 });

// Financial history is never hard-deleted (mirrors Payment's delete guards).
expenseSchema.pre('deleteOne', { document: true, query: false }, function preventDocumentDelete() {
  throw new Error('Expense records cannot be deleted. Void the expense instead.');
});
expenseSchema.pre(
  ['deleteOne', 'deleteMany', 'findOneAndDelete'],
  function preventExpenseDelete() {
    throw new Error('Expense records cannot be deleted. Void the expense instead.');
  },
);

const Expense = mongoose.models.Expense || mongoose.model('Expense', expenseSchema);

export default Expense;
