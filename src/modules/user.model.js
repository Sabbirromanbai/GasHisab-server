import mongoose from 'mongoose';

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    // Normalize email before the unique index so casing cannot create duplicate accounts.
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 254,
      match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    },
    status: {
      type: String,
      enum: ['active', 'suspended'],
      default: 'active',
      required: true,
    },
    // Platform-level role for SaaS administration. Orthogonal to business roles
    // (owner/admin/staff) which live on BusinessMember. Default 'none' ensures
    // existing and new users never accidentally receive platform privileges.
    platformRole: {
      type: String,
      enum: ['none', 'super_admin'],
      default: 'none',
      required: true,
    },
    // These fields are written by Better Auth into this same users collection.
    emailVerified: { type: Boolean, default: false },
    image: { type: String, default: null },
    // Optional contact phone. Set by the dealer when creating a staff
    // (salesman) account; Better Auth does not manage this field.
    phone: { type: String, trim: true, maxlength: 20 },
    // One free trial per USER (owner policy, Phase 2B Task 5 option A):
    // stamped atomically in the business-creation transaction when this
    // user's first business claims the free first month. Absent on users
    // who have never claimed it — including pre-policy users, whose
    // eligibility is then decided by existing owner memberships (see
    // business.service createBusiness), never retroactively changed.
    freeTrialClaimedAt: { type: Date },
    freeTrialBusinessId: { type: mongoose.Schema.Types.ObjectId, ref: 'Business' },
  },
  { timestamps: true },
);

userSchema.index({ email: 1 }, { unique: true });
// Partial unique index prevents more than one super admin at the database level.
// This is the atomic safeguard against concurrent/repeated bootstrap.
userSchema.index(
  { platformRole: 1 },
  { unique: true, partialFilterExpression: { platformRole: 'super_admin' } },
);

const User = mongoose.models.User || mongoose.model('User', userSchema);

export default User;
