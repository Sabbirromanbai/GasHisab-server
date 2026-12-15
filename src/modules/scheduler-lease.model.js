import mongoose from 'mongoose';

/**
 * Scheduler lease (Phase 2D): one document per named background job
 * (`_id` is the job key, e.g. 'automation'). The holder is identified by
 * a random `owner` token and must renew before `expiresAt`; an expired
 * lease may be claimed atomically by another process, so a crashed
 * instance never blocks the scheduler forever and two instances never
 * run the same job at once. This is platform state, not tenant data —
 * it deliberately carries no `businessId`.
 */
const schedulerLeaseSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    owner: { type: String, required: true },
    acquiredAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

const SchedulerLease = mongoose.models.SchedulerLease
  || mongoose.model('SchedulerLease', schedulerLeaseSchema);

export default SchedulerLease;
