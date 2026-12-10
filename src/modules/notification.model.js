import mongoose from 'mongoose';

/**
 * Automation notification (V1). Created by automation.service only;
 * the dealer reads them in the Automation Center / notification bell.
 * `dedupeKey` + `createdAt` together implement the cooldown rules:
 * the service checks for a recent row with the same key before creating
 * a new one, so the same alert is never spammed.
 */
const notificationSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
      immutable: true, // a notification can never move tenant
    },
    type: {
      type: String,
      enum: ['low_stock', 'due_reminder', 'daily_report', 'monthly_report'],
      required: true,
    },
    level: {
      type: String,
      enum: ['info', 'warning', 'urgent'],
      default: 'info',
      required: true,
    },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    body: { type: String, required: true, trim: true, maxlength: 1000 },
    // Rule-specific payload, e.g. { customerId, phone, waLink } for a due
    // reminder, or { productId, fullQty, newQty, totalQty } for low stock,
    // or the daily report summary. Plain object; never trusted from requests.
    data: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    isRead: { type: Boolean, default: false, required: true },
    readAt: { type: Date, default: null },
    // e.g. "low_stock:<productId>", "due_reminder:<customerId>",
    // "daily_report:2026-12-06", "monthly_report:2026-11".
    // Used for cooldown / once-per-day / once-per-month checks.
    dedupeKey: { type: String, required: true, trim: true, maxlength: 200 },
  },
  { timestamps: true },
);

// Cooldown lookups: latest notification for one business + dedupe key.
notificationSchema.index({ businessId: 1, dedupeKey: 1, createdAt: -1 });
// Bell list: newest first per business, plus unread filtering.
notificationSchema.index({ businessId: 1, isRead: 1, createdAt: -1 });

const Notification = mongoose.models.Notification || mongoose.model('Notification', notificationSchema);

export default Notification;
