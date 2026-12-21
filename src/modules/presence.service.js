/**
 * Presence heartbeat + admin live view.
 * Heartbeat: dashboard sends one every ~60s while open (section name
 * only). Online = lastSeen within 2.5 minutes.
 */
import Business from './business.model.js';
import BusinessMember from './business-member.model.js';
import Customer from './customer.model.js';
import Expense from './expense.model.js';
import PresenceDaily from './presence.model.js';
import Purchase from './purchase.model.js';
import Sale from './sale.model.js';
import StockMovement from './stock-movement.model.js';
import User from './user.model.js';

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const ONLINE_WINDOW_MS = 150 * 1000;

export const dhakaDateKey = (date = new Date()) =>
  new Date(date.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);

const cleanSection = (value) =>
  typeof value === 'string' && /^[a-z0-9-]{1,40}$/.test(value) ? value : 'dashboard';

export const recordHeartbeat = async ({ userId, section, now = new Date() }) => {
  const dateKey = dhakaDateKey(now);
  const clean = cleanSection(section);
  const members = await BusinessMember.find({ userId, status: 'active' })
    .select('businessId')
    .lean();
  const businessIds = members.map((m) => m.businessId);
  await PresenceDaily.updateOne(
    { userId, dateKey },
    {
      $set: { lastSeenAt: now, lastSection: clean, businessIds },
      $setOnInsert: { firstSeenAt: now },
      $inc: { heartbeatCount: 1 },
      $addToSet: { sections: clean },
    },
    { upsert: true },
  );
  return { ok: true, dateKey };
};

const userMap = async (userIds) => {
  const users = await User.find({ _id: { $in: userIds } }).select('_id name email').lean();
  return new Map(users.map((u) => [String(u._id), u]));
};

/**
 * Admin live view: who is online now, who was active today, and a
 * privacy-safe activity feed (action type + shop + person + time —
 * never amounts, customer names, or typed content).
 */
export const getAdminLive = async ({ now = new Date() } = {}) => {
  const todayKey = dhakaDateKey(now);
  const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const [todayPresence, sales, movements, purchases, expenses, customers] = await Promise.all([
    PresenceDaily.find({ dateKey: todayKey }).sort({ lastSeenAt: -1 }).limit(200).lean(),
    Sale.find({ createdAt: { $gte: since24h } }).sort({ createdAt: -1 }).limit(30)
      .select('businessId createdBy createdAt').lean(),
    StockMovement.find({ createdAt: { $gte: since24h } }).sort({ createdAt: -1 }).limit(30)
      .select('businessId createdBy createdAt').lean(),
    Purchase.find({ createdAt: { $gte: since24h } }).sort({ createdAt: -1 }).limit(20)
      .select('businessId createdBy createdAt').lean(),
    Expense.find({ createdAt: { $gte: since24h } }).sort({ createdAt: -1 }).limit(20)
      .select('businessId createdBy createdAt').lean(),
    Customer.find({ createdAt: { $gte: since24h } }).sort({ createdAt: -1 }).limit(20)
      .select('businessId createdBy createdAt').lean().catch(() => []),
  ]);

  const allUserIds = [
    ...todayPresence.map((p) => p.userId),
    ...[...sales, ...movements, ...purchases, ...expenses, ...customers]
      .map((e) => e.createdBy).filter(Boolean),
  ];
  const users = await userMap([...new Map(allUserIds.map((id) => [String(id), id])).values()]);

  const businessIds = [
    ...todayPresence.flatMap((p) => p.businessIds ?? []),
    ...[...sales, ...movements, ...purchases, ...expenses, ...customers].map((e) => e.businessId),
  ];
  const businesses = await Business.find({
    _id: { $in: [...new Map(businessIds.map((id) => [String(id), id])).values()] },
  }).select('_id name').lean();
  const businessById = new Map(businesses.map((b) => [String(b._id), b.name]));

  const presence = todayPresence.map((p) => {
    const user = users.get(String(p.userId));
    return {
      userId: String(p.userId),
      name: user?.name ?? null,
      email: user?.email ?? null,
      isDemo: user?.email?.toLowerCase() === 'demo@gashisab.app',
      online: now.getTime() - new Date(p.lastSeenAt).getTime() <= ONLINE_WINDOW_MS,
      firstSeenAt: p.firstSeenAt,
      lastSeenAt: p.lastSeenAt,
      lastSection: p.lastSection ?? null,
      sections: p.sections ?? [],
      heartbeatCount: p.heartbeatCount,
      businesses: (p.businessIds ?? []).map((id) => ({
        businessId: String(id),
        name: businessById.get(String(id)) ?? null,
      })),
    };
  });

  const feedItem = (type) => (e) => ({
    type,
    at: e.createdAt,
    businessId: String(e.businessId),
    businessName: businessById.get(String(e.businessId)) ?? null,
    userName: e.createdBy ? users.get(String(e.createdBy))?.name ?? null : null,
  });
  const feed = [
    ...sales.map(feedItem('sale')),
    ...movements.map(feedItem('stock')),
    ...purchases.map(feedItem('purchase')),
    ...expenses.map(feedItem('expense')),
    ...customers.map(feedItem('customer')),
    ...todayPresence.map((p) => ({
      type: 'login',
      at: p.firstSeenAt,
      businessId: p.businessIds?.[0] ? String(p.businessIds[0]) : null,
      businessName: p.businessIds?.[0] ? businessById.get(String(p.businessIds[0])) ?? null : null,
      userName: users.get(String(p.userId))?.name ?? null,
    })),
  ]
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, 50);

  return {
    onlineNow: presence.filter((p) => p.online),
    activeToday: presence,
    feed,
    generatedAt: now,
  };
};

/** Per-dealer activity proof for the detail page (last 7 Dhaka days). */
export const getDealerActivityProof = async ({ businessId, ownerUserId, now = new Date() }) => {
  const dayKeys = Array.from({ length: 7 }, (_, i) =>
    dhakaDateKey(new Date(now.getTime() - (6 - i) * 24 * 60 * 60 * 1000)));
  const todayStart = new Date(`${dayKeys[6]}T00:00:00+06:00`);
  const weekStart = new Date(`${dayKeys[0]}T00:00:00+06:00`);

  const memberIds = ownerUserId ? [ownerUserId] : [];
  const staff = await BusinessMember.find({ businessId, status: 'active' }).select('userId').lean();
  const userIds = [...new Map([...memberIds, ...staff.map((m) => m.userId)]
    .map((id) => [String(id), id])).values()];

  const [presenceRows, entriesToday, entriesWeek, lastPresence] = await Promise.all([
    PresenceDaily.find({ userId: { $in: userIds }, dateKey: { $in: dayKeys } }).lean(),
    Promise.all([
      Sale.countDocuments({ businessId, createdAt: { $gte: todayStart } }),
      StockMovement.countDocuments({ businessId, createdAt: { $gte: todayStart } }),
      Purchase.countDocuments({ businessId, createdAt: { $gte: todayStart } }),
      Expense.countDocuments({ businessId, createdAt: { $gte: todayStart } }),
    ]),
    Promise.all([
      Sale.aggregate([{ $match: { businessId, createdAt: { $gte: weekStart } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Dhaka' } }, n: { $sum: 1 } } }]),
      StockMovement.aggregate([{ $match: { businessId, createdAt: { $gte: weekStart } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Dhaka' } }, n: { $sum: 1 } } }]),
    ]),
    PresenceDaily.findOne({ userId: { $in: userIds } }).sort({ lastSeenAt: -1 }).lean(),
  ]);

  const entryByDay = new Map();
  for (const rows of entriesWeek) {
    for (const row of rows) entryByDay.set(row._id, (entryByDay.get(row._id) ?? 0) + row.n);
  }
  const presentDays = new Set(presenceRows.map((p) => p.dateKey));
  const last7Days = dayKeys.map((dateKey) => ({
    dateKey,
    present: presentDays.has(dateKey),
    entries: entryByDay.get(dateKey) ?? 0,
    firstSeenAt: presenceRows.filter((p) => p.dateKey === dateKey)
      .sort((a, b) => new Date(a.firstSeenAt) - new Date(b.firstSeenAt))[0]?.firstSeenAt ?? null,
    lastSeenAt: presenceRows.filter((p) => p.dateKey === dateKey)
      .sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt))[0]?.lastSeenAt ?? null,
  }));
  const activeDays7 = last7Days.filter((d) => d.present || d.entries > 0).length;

  return {
    online: lastPresence
      ? now.getTime() - new Date(lastPresence.lastSeenAt).getTime() <= ONLINE_WINDOW_MS
      : false,
    lastSeenAt: lastPresence?.lastSeenAt ?? null,
    lastLoginAt: presenceRows.length
      ? presenceRows.sort((a, b) => new Date(b.firstSeenAt) - new Date(a.firstSeenAt))[0].firstSeenAt
      : lastPresence?.firstSeenAt ?? null,
    entriesToday: entriesToday.reduce((a, b) => a + b, 0),
    activeDays7,
    regular: activeDays7 >= 4,
    last7Days,
  };
};
