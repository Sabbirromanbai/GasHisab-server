import mongoose from 'mongoose';

const customerSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
      immutable: true, // a customer can never move tenant
    },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    // `phone` preserved. Requirement `mobile`: `mobile` additive alias; households may share; blank handled safely; not unique.
    phone: { type: String, trim: true, maxlength: 32 }, // preserved; not required (name is the only required field)
    mobile: { type: String, trim: true, maxlength: 32 },
    address: { type: String, trim: true, maxlength: 500 },
    // Optional GPS location for delivery: captured coordinates and/or a
    // pasted Google Maps link. Additive; absent on historical rows.
    location: {
      type: new mongoose.Schema(
        {
          lat: { type: Number, min: -90, max: 90, validate: { validator: Number.isFinite, message: 'Latitude must be a finite number.' } },
          lng: { type: Number, min: -180, max: 180, validate: { validator: Number.isFinite, message: 'Longitude must be a finite number.' } },
          mapsUrl: { type: String, trim: true, maxlength: 500 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    notes: { type: String, trim: true, maxlength: 1000 },
    // Opening due (আগের বাকি): amount this customer already owed before
    // joining GasHisab, integer poisha, set once at creation. Paid down via
    // append-only Payment rows (sourceType 'opening_due'); the remaining
    // balance is derived in opening-due.js, never cached here.
    openingDuePoisha: {
      type: Number, default: 0, min: 0,
      validate: { validator: Number.isSafeInteger, message: 'Opening due must be a whole number of poisha.' },
    },
    status: {
      type: String,
      enum: ['active', 'inactive'],
      default: 'active',
      required: true,
    },
  },
  { timestamps: true },
);

// Phone numbers are indexed for tenant lookups but are not unique; households may share one.
customerSchema.index({ businessId: 1, status: 1, name: 1 });
customerSchema.index({ businessId: 1, phone: 1 });
customerSchema.index({ businessId: 1, mobile: 1 });
// Phase 2D: opening-due lookups (dashboard, customer-due report, due
// reminders) match businessId + openingDuePoisha > 0 on every run;
// partial so only customers who actually carry an opening due are indexed.
customerSchema.index(
  { businessId: 1, openingDuePoisha: 1 },
  { partialFilterExpression: { openingDuePoisha: { $gt: 0 } } },
);

const Customer = mongoose.models.Customer || mongoose.model('Customer', customerSchema);

export default Customer;
