import mongoose from 'mongoose';

/**
 * Dealer-defined expense category (Phase 2 Step 8). Tenant-owned.
 * A starter set of defaults (transport, godown rent, staff, fuel, ...) is
 * seeded per business by expense.service; dealers may add their own.
 * Categories are never hard-deleted — `deactivate` flips `status`, mirroring
 * Customer/Supplier. `nameKey` (lowercased name) enforces per-tenant
 * uniqueness regardless of casing.
 */
const expenseCategorySchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
      immutable: true, // a category can never move tenant
    },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    nameKey: { type: String, required: true, trim: true, maxlength: 60, immutable: true },
    // True for the seeded starter set; false for dealer-created categories.
    isDefault: { type: Boolean, default: false, required: true },
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active',
      required: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  { timestamps: true },
);

expenseCategorySchema.index({ businessId: 1, nameKey: 1 }, { unique: true });
expenseCategorySchema.index({ businessId: 1, status: 1, name: 1 });

const ExpenseCategory =
  mongoose.models.ExpenseCategory || mongoose.model('ExpenseCategory', expenseCategorySchema);

export default ExpenseCategory;
