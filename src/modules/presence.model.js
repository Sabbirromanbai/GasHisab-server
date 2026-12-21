import mongoose from 'mongoose';

/**
 * Daily presence aggregate — one row per user per Dhaka day.
 * Privacy-safe by design: only WHEN the user was in the app and WHICH
 * section (e.g. "sales") they opened. No IP, no location, no device
 * fingerprint, no content of anything they typed or viewed.
 * Kept forever (tiny rows) so "who comes regularly" survives even
 * after the dealer closes the app / leaves.
 */
const presenceDailySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    dateKey: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    businessIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Business' }],
    firstSeenAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    heartbeatCount: { type: Number, default: 1, min: 0 },
    sections: [{ type: String, maxlength: 40 }],
    lastSection: { type: String, maxlength: 40 },
  },
  { timestamps: true },
);

presenceDailySchema.index({ userId: 1, dateKey: 1 }, { unique: true });
presenceDailySchema.index({ lastSeenAt: -1 });
presenceDailySchema.index({ dateKey: 1, lastSeenAt: -1 });

const PresenceDaily =
  mongoose.models.PresenceDaily || mongoose.model('PresenceDaily', presenceDailySchema);

export default PresenceDaily;
