import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Customer from '../src/modules/customer.model.js';
import Expense from '../src/modules/expense.model.js';
import ExpenseCategory from '../src/modules/expense-category.model.js';
import Notification from '../src/modules/notification.model.js';
import Product from '../src/modules/product.model.js';
import Sale from '../src/modules/sale.model.js';
import Stock from '../src/modules/stock.model.js';
import User from '../src/modules/user.model.js';
import { checkDueReminders, checkLowStock, generateDailyReport, generateMonthlyReport, normalizeBdPhone } from '../src/modules/automation.service.js';
import { dhakaMonthRange } from '../src/modules/report.service.js';
import { createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';
import { seedTrialSubscription } from './support/trial-subscription.js';

/**
 * Automation V1: low-stock alerts (24h cooldown), due reminders
 * (7d warning / 15d urgent + wa.me link), daily report (once per day),
 * monthly report (once per month, previous month + comparison), and
 * the tenant-scoped /api/automation endpoints.
 */
const password = 'correct horse battery staple';
const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date();
const daysAgo = (days) => new Date(now.getTime() - days * DAY_MS);

let businessA; let businessB; let actorA; let customerA; let customerWarn; let productA;

// --- HTTP fixtures (built in `before`, used by the endpoint tests) ---
let app; let server; let baseUrl; let origin; let auth;

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  const stamp = Date.now();
  businessA = await Business.create({ name: 'Auto A', slug: `auto-a-${stamp}`, status: 'active' });
  businessB = await Business.create({ name: 'Auto B', slug: `auto-b-${stamp}`, status: 'active' });
  actorA = await User.create({ name: 'Owner A', email: `auto-a-${stamp}@example.test`, status: 'active' });
  await BusinessMember.create({ businessId: businessA._id, userId: actorA._id, role: 'owner', status: 'active' });
  customerA = await Customer.create({
    businessId: businessA._id, name: 'Rahim Uddin', phone: '01712345678', mobile: '01712345678', status: 'active',
  });
  customerWarn = await Customer.create({
    businessId: businessA._id, name: 'Karim Mia', phone: '+8801812345678', status: 'active',
  });
  productA = await Product.create({
    businessId: businessA._id, brand: 'omera', cylinderSizeKg: 12,
    purchasePrice: 40000, sellingPrice: 50000, status: 'active', kind: 'lpg_cylinder',
  });
  // Sellable stock 3 full + 2 new = 5, below the default threshold of 10.
  await Stock.create({ businessId: businessA._id, productId: productA._id, warehouseId: null, fullQty: 3, emptyQty: 0, newQty: 2 });
  await Notification.syncIndexes();

  // HTTP app (same pattern as backend-gaps.integration.test.js).
  const portServer = http.createServer();
  await new Promise((resolve, reject) => portServer.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  baseUrl = origin;
  const config = {
    baseURL: origin, secret: randomBytes(32).toString('base64'), allowedOrigins: [origin],
    production: false, environment: 'test', cookieSameSite: 'lax', trustedProxyHops: 0,
  };
  const mongoClient = mongoose.connection.getClient();
  auth = createBetterAuth({ db: mongoClient.db('gashisab_test'), mongoClient, config });
  app = (await import('../src/app.js')).createApp({ auth, config });
  server = app.listen(port, '127.0.0.1');
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
});

after(async () => {
  if (server) {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
  if (mongoose.connection.readyState === 1) {
    const db = mongoose.connection.db;
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

const makeSale = ({ business, customer, actor, saleDate, total = 100000, paid = 40000 }) => Sale.create({
  businessId: business._id, customerId: customer._id,
  invoiceNumber: `inv-${Math.random().toString(16).slice(2)}`,
  saleDate,
  items: [{ productId: productA._id, kind: 'lpg_cylinder', brand: 'omera', cylinderSizeKg: 12, quantity: 2, unitPrice: 50000, lineTotal: 100000 }],
  subtotal: 100000, discount: 0, total, paidAmount: paid, dueAmount: total - paid,
  status: paid >= total ? 'paid' : 'partially_paid', createdBy: actor._id,
});

// ---------- service: phone normalization ----------

test('normalizeBdPhone converts local numbers to 880 format', () => {
  assert.equal(normalizeBdPhone('01712345678'), '8801712345678');
  assert.equal(normalizeBdPhone('+880 1712-345678'), '8801712345678');
  assert.equal(normalizeBdPhone('8801712345678'), '8801712345678');
  assert.equal(normalizeBdPhone(''), null);
  assert.equal(normalizeBdPhone(undefined), null);
});

// ---------- service: low stock + cooldown ----------

test('low stock creates 1 notification; second run within 24h cooldown creates 0', async () => {
  const first = await checkLowStock(businessA, { now });
  assert.equal(first, 1);
  const notes = await Notification.find({ businessId: businessA._id, type: 'low_stock' }).lean();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, 'warning');
  assert.equal(notes[0].data.totalQty, 5);
  assert.equal(notes[0].data.fullQty, 3);
  assert.equal(notes[0].data.newQty, 2);
  assert.equal(notes[0].data.brand, 'omera');
  assert.equal(notes[0].isRead, false);

  const second = await checkLowStock(businessA, { now });
  assert.equal(second, 0);
  assert.equal(await Notification.countDocuments({ businessId: businessA._id, type: 'low_stock' }), 1);

  // Business B has no stock rows at all -> nothing created, nothing leaked.
  assert.equal(await checkLowStock(businessB, { now }), 0);
});

// ---------- service: due reminders ----------

test('due reminder: 20-day-old due is urgent and carries a wa.me link; cooldown blocks duplicates', async () => {
  await makeSale({ business: businessA, customer: customerA, actor: actorA, saleDate: daysAgo(20) });
  const created = await checkDueReminders(businessA, { now });
  assert.equal(created, 1);

  const note = await Notification.findOne({ businessId: businessA._id, type: 'due_reminder' }).lean();
  assert.equal(note.level, 'urgent'); // 20 days >= 15
  assert.equal(note.data.customerId, String(customerA._id));
  assert.equal(note.data.duePoisha, 60000);
  assert.equal(note.data.ageDays, 20);
  assert.ok(note.data.waLink.startsWith('https://wa.me/8801712345678?text='));
  // Prefilled Bangla text is URL-encoded inside the link.
  assert.ok(decodeURIComponent(note.data.waLink).includes('বাকি'));

  assert.equal(await checkDueReminders(businessA, { now }), 0); // cooldown
});

test('due reminder: 10-day-old due is warning level', async () => {
  await makeSale({ business: businessA, customer: customerWarn, actor: actorA, saleDate: daysAgo(10), total: 100000, paid: 90000 });
  const created = await checkDueReminders(businessA, { now });
  assert.equal(created, 1); // customerA is still inside its 24h cooldown
  const note = await Notification.findOne({
    businessId: businessA._id, type: 'due_reminder', 'data.customerId': String(customerWarn._id),
  }).lean();
  assert.ok(note);
  assert.equal(note.level, 'warning'); // 10 days: >= 7 and < 15
  assert.equal(note.data.duePoisha, 10000);
  assert.ok(note.data.waLink.startsWith('https://wa.me/8801812345678?text='));
});

// ---------- service: daily report ----------

test('daily report: created once per day with sale / cash / due / expense / profit summary', async () => {
  // One sale TODAY (fully consistent totals) + one posted expense today.
  await makeSale({ business: businessA, customer: customerA, actor: actorA, saleDate: now });
  const category = await ExpenseCategory.create({
    businessId: businessA._id, name: 'Transport', nameKey: 'transport', createdBy: actorA._id,
  });
  await Expense.create({
    businessId: businessA._id, expenseNumber: 'EXP-AUTO-1', categoryId: category._id, category: 'Transport',
    amountPoisha: 5000, expenseDate: now, method: 'cash', status: 'posted', createdBy: actorA._id,
    idempotencyKey: 'auto-exp-1',
  });

  assert.equal(await generateDailyReport(businessA, now), 1);
  const note = await Notification.findOne({ businessId: businessA._id, type: 'daily_report' }).lean();
  assert.equal(note.level, 'info');
  assert.equal(note.data.saleTotalPoisha, 100000);
  assert.equal(note.data.cashCollectedPoisha, 40000);
  assert.equal(note.data.newDuePoisha, 60000);
  assert.equal(note.data.expenseTotalPoisha, 5000);
  // Margin: 2 x (50000 - 40000) = 20000, minus expense 5000 = 15000.
  assert.equal(note.data.estimatedProfitPoisha, 15000);

  assert.equal(await generateDailyReport(businessA, now), 0); // once per day
  assert.equal(await Notification.countDocuments({ businessId: businessA._id, type: 'daily_report' }), 1);
});

// ---------- service: monthly report ----------

// Dhaka month ranges relative to `now`: previous month = the default
// target of generateMonthlyReport; the month before it = comparison base.
const currentMonthRange = dhakaMonthRange(now);
const prevMonthRange = dhakaMonthRange(new Date(currentMonthRange.start.getTime() - 1));
const beforeMonthRange = dhakaMonthRange(new Date(prevMonthRange.start.getTime() - 1));
const prevMonthMid = new Date(prevMonthRange.start.getTime() + 10 * DAY_MS);
const beforeMonthMid = new Date(beforeMonthRange.start.getTime() + 10 * DAY_MS);
const monthKeyOf = (range) => new Date(range.start.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(0, 7);

const makeMonthSale = ({ business, customer, actor, product, saleDate, quantity, unitPrice = 50000, paid }) => {
  const total = quantity * unitPrice;
  return Sale.create({
    businessId: business._id, customerId: customer._id,
    invoiceNumber: `inv-${Math.random().toString(16).slice(2)}`,
    saleDate,
    items: [{ productId: product._id, kind: 'lpg_cylinder', brand: 'omera', cylinderSizeKg: 12, quantity, unitPrice, lineTotal: total }],
    subtotal: total, discount: 0, total, paidAmount: paid, dueAmount: total - paid,
    status: paid >= total ? 'paid' : 'partially_paid', createdBy: actor._id,
  });
};

const makeMonthProduct = (business) => Product.create({
  businessId: business._id, brand: 'omera', cylinderSizeKg: 12,
  purchasePrice: 40000, sellingPrice: 50000, status: 'active', kind: 'lpg_cylinder',
});

test('monthly report: previous month totals + comparison vs month before; second run creates 0', async () => {
  const stamp = Date.now();
  const businessM = await Business.create({ name: 'Auto Monthly', slug: `auto-monthly-${stamp}`, status: 'active' });
  const customerM = await Customer.create({ businessId: businessM._id, name: 'Monthly Customer', phone: '01512345678', status: 'active' });
  const productM = await makeMonthProduct(businessM);

  // Previous (target) month: 4 cylinders x 50000 = 200000, paid 120000,
  // plus one posted expense of 10000.
  await makeMonthSale({ business: businessM, customer: customerM, actor: actorA, product: productM, saleDate: prevMonthMid, quantity: 4, paid: 120000 });
  const categoryM = await ExpenseCategory.create({
    businessId: businessM._id, name: 'Transport', nameKey: 'transport', createdBy: actorA._id,
  });
  await Expense.create({
    businessId: businessM._id, expenseNumber: 'EXP-AUTO-M1', categoryId: categoryM._id, category: 'Transport',
    amountPoisha: 10000, expenseDate: prevMonthMid, method: 'cash', status: 'posted', createdBy: actorA._id,
    idempotencyKey: 'auto-exp-m1',
  });
  // Month before that: 2 cylinders x 50000 = 100000, fully paid, no expense.
  await makeMonthSale({ business: businessM, customer: customerM, actor: actorA, product: productM, saleDate: beforeMonthMid, quantity: 2, paid: 100000 });

  // No target passed -> defaults to the previous month.
  assert.equal(await generateMonthlyReport(businessM), 1);
  const note = await Notification.findOne({ businessId: businessM._id, type: 'monthly_report' }).lean();
  assert.equal(note.level, 'info');
  assert.equal(note.dedupeKey, `monthly_report:${monthKeyOf(prevMonthRange)}`);
  assert.equal(note.data.month, monthKeyOf(prevMonthRange));
  assert.equal(note.data.salesCount, 1);
  assert.equal(note.data.saleTotalPoisha, 200000);
  assert.equal(note.data.cashCollectedPoisha, 120000);
  assert.equal(note.data.newDuePoisha, 80000);
  assert.equal(note.data.expenseTotalPoisha, 10000);
  // Margin: 4 x (50000 - 40000) = 40000, minus expense 10000 = 30000.
  assert.equal(note.data.estimatedProfitPoisha, 30000);
  assert.equal(note.data.totalQuantitySold, 4);
  // Comparison vs month before: sale 100000 -> 200000 (+100%),
  // profit 20000 -> 30000 (+50%).
  assert.equal(note.data.comparison.previousMonth, monthKeyOf(beforeMonthRange));
  assert.equal(note.data.comparison.saleTotalPoisha, 100000);
  assert.equal(note.data.comparison.estimatedProfitPoisha, 20000);
  assert.equal(note.data.comparison.saleChangePct, 100);
  assert.equal(note.data.comparison.profitChangePct, 50);

  assert.equal(await generateMonthlyReport(businessM), 0); // once per month
  assert.equal(await Notification.countDocuments({ businessId: businessM._id, type: 'monthly_report' }), 1);
});

test('monthly report: comparison is null when the month before has no data', async () => {
  const stamp = Date.now();
  const businessN = await Business.create({ name: 'Auto Monthly Solo', slug: `auto-monthly-solo-${stamp}`, status: 'active' });
  const customerN = await Customer.create({ businessId: businessN._id, name: 'Solo Customer', phone: '01612345678', status: 'active' });
  const productN = await makeMonthProduct(businessN);
  await makeMonthSale({ business: businessN, customer: customerN, actor: actorA, product: productN, saleDate: prevMonthMid, quantity: 1, paid: 50000 });

  // Explicit target: any instant inside the wanted month.
  assert.equal(await generateMonthlyReport(businessN, prevMonthMid), 1);
  const note = await Notification.findOne({ businessId: businessN._id, type: 'monthly_report' }).lean();
  assert.equal(note.data.month, monthKeyOf(prevMonthRange));
  assert.equal(note.data.saleTotalPoisha, 50000);
  assert.equal(note.data.estimatedProfitPoisha, 10000); // 1 x (50000 - 40000)
  assert.equal(note.data.comparison.previousMonth, monthKeyOf(beforeMonthRange));
  assert.equal(note.data.comparison.saleChangePct, null);
  assert.equal(note.data.comparison.profitChangePct, null);
});

// ---------- HTTP endpoints ----------

const request = (path, { cookie, method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
  const outgoing = http.request(`${baseUrl}${path}`, {
    method, agent: false,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), origin, ...(cookie ? { cookie } : {}), ...headers },
  }, (incoming) => {
    const chunks = [];
    incoming.on('data', (chunk) => chunks.push(chunk));
    incoming.on('end', () => resolve({
      status: incoming.statusCode, headers: incoming.headers,
      json: async () => JSON.parse(Buffer.concat(chunks).toString()),
    }));
  });
  outgoing.on('error', reject);
  if (body) outgoing.write(body);
  outgoing.end();
});

const cookieFrom = (response) => {
  const cookies = response.headers['set-cookie'];
  return Array.isArray(cookies) ? cookies.map((c) => c.split(';', 1)[0]).join('; ') : undefined;
};

const createAuthUser = async (prefix) => {
  const context = await auth.$context;
  const email = `${prefix}-${randomBytes(8).toString('hex')}@example.test`;
  const createdUser = await context.internalAdapter.createUser(
    { name: `Test User ${prefix}`, email, emailVerified: false, status: 'active' },
    { method: 'email-password' },
  );
  await context.internalAdapter.createAccount({
    accountId: createdUser.id, providerId: 'credential', userId: createdUser.id,
    password: await context.password.hash(password),
  });
  const loginRes = await request('/api/auth/sign-in/email', {
    method: 'POST', body: JSON.stringify({ email, password }),
    headers: { 'x-gashisab-client-ip': `10.${Math.floor(Math.random() * 250) + 1}.20.30` },
  });
  assert.equal(loginRes.status, 200);
  return { user: await User.findById(createdUser.id), cookie: cookieFrom(loginRes) };
};

const makeHttpTenant = async (prefix, { withData = false } = {}) => {
  const { user, cookie } = await createAuthUser(prefix);
  const business = await Business.create({ name: prefix, slug: `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}` });
  await BusinessMember.create({ businessId: business._id, userId: user._id, role: 'owner', status: 'active' });
  await seedTrialSubscription(business._id);
  let product; let customer;
  if (withData) {
    product = await Product.create({
      businessId: business._id, brand: 'omera', cylinderSizeKg: 12,
      purchasePrice: 40000, sellingPrice: 50000, status: 'active', kind: 'lpg_cylinder',
    });
    await Stock.create({ businessId: business._id, productId: product._id, warehouseId: null, fullQty: 2, emptyQty: 0, newQty: 0 });
    customer = await Customer.create({ businessId: business._id, name: 'Http Customer', phone: '01912345678', status: 'active' });
    await Sale.create({
      businessId: business._id, customerId: customer._id,
      invoiceNumber: `inv-http-${Math.random().toString(16).slice(2)}`, saleDate: daysAgo(16),
      items: [{ productId: product._id, kind: 'lpg_cylinder', brand: 'omera', cylinderSizeKg: 12, quantity: 1, unitPrice: 50000, lineTotal: 50000 }],
      subtotal: 50000, discount: 0, total: 50000, paidAmount: 0, dueAmount: 50000,
      status: 'unpaid', createdBy: user._id,
    });
  }
  return { user, cookie, business, headers: { 'x-business-id': String(business._id) } };
};

let tenantC; let tenantD; let firstNotificationId;

test('POST /api/automation/run-now runs the rules for the caller business and returns counts', async () => {
  tenantC = await makeHttpTenant('auto-http-c', { withData: true });
  tenantD = await makeHttpTenant('auto-http-d');

  const res = await request('/api/automation/run-now', { method: 'POST', cookie: tenantC.cookie, headers: tenantC.headers, body: JSON.stringify({}) });
  assert.equal(res.status, 200);
  const { counts } = await res.json();
  assert.equal(counts.lowStock, 1);
  assert.equal(counts.dueReminders, 1);
  assert.equal(counts.dailyReport, 1);
  assert.equal(counts.monthlyReport, 1);
  assert.equal(counts.total, 4);

  // Second run: cooldowns + daily/monthly dedupe mean nothing new.
  const again = await request('/api/automation/run-now', { method: 'POST', cookie: tenantC.cookie, headers: tenantC.headers, body: JSON.stringify({}) });
  const againBody = await again.json();
  assert.equal(againBody.counts.total, 0);
});

test('GET /api/automation/notifications lists with unreadCount; PATCH read marks one read', async () => {
  const list = await request('/api/automation/notifications', { cookie: tenantC.cookie, headers: tenantC.headers });
  assert.equal(list.status, 200);
  const body = await list.json();
  assert.equal(body.total, 4);
  assert.equal(body.unreadCount, 4);
  assert.equal(body.notifications.length, 4);
  const due = body.notifications.find((n) => n.type === 'due_reminder');
  assert.equal(due.level, 'urgent'); // 16-day-old due
  assert.ok(due.data.waLink.startsWith('https://wa.me/8801912345678?text='));
  firstNotificationId = body.notifications[0]._id;

  const read = await request(`/api/automation/notifications/${firstNotificationId}/read`, {
    method: 'PATCH', cookie: tenantC.cookie, headers: tenantC.headers, body: JSON.stringify({}),
  });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).notification.isRead, true);

  const afterRead = await request('/api/automation/notifications', { cookie: tenantC.cookie, headers: tenantC.headers });
  assert.equal((await afterRead.json()).unreadCount, 3);
});

test('tenant isolation: another business sees no notifications and cannot mark one read', async () => {
  const listD = await request('/api/automation/notifications', { cookie: tenantD.cookie, headers: tenantD.headers });
  assert.equal(listD.status, 200);
  const bodyD = await listD.json();
  assert.equal(bodyD.total, 0);
  assert.equal(bodyD.unreadCount, 0);

  const crossRead = await request(`/api/automation/notifications/${firstNotificationId}/read`, {
    method: 'PATCH', cookie: tenantD.cookie, headers: tenantD.headers, body: JSON.stringify({}),
  });
  assert.equal(crossRead.status, 404);

  const anon = await request('/api/automation/notifications');
  assert.equal(anon.status, 401);
});

test('PATCH read-all clears badge; new alert after that is unread again', async () => {
  const before = await (await request('/api/automation/notifications', { cookie: tenantC.cookie, headers: tenantC.headers })).json();
  assert.ok(before.unreadCount > 0);
  const res = await request('/api/automation/notifications/read-all', {
    method: 'PATCH', cookie: tenantC.cookie, headers: tenantC.headers, body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.markedRead, before.unreadCount);
  assert.equal(body.unreadCount, 0);
  const after = await (await request('/api/automation/notifications', { cookie: tenantC.cookie, headers: tenantC.headers })).json();
  assert.equal(after.unreadCount, 0);
  assert.ok(after.notifications.every((n) => n.isRead && n.readAt));
  // Idempotent: second call marks nothing.
  const again = await (await request('/api/automation/notifications/read-all', {
    method: 'PATCH', cookie: tenantC.cookie, headers: tenantC.headers, body: JSON.stringify({}),
  })).json();
  assert.equal(again.markedRead, 0);
  // A genuinely new notification appears unread (badge back).
  const Notification = (await import('../src/modules/notification.model.js')).default;
  await Notification.create({
    businessId: tenantC.business._id, type: 'low_stock', level: 'warning',
    title: 'Low stock: test', body: 'test', dedupeKey: 'low_stock:read-all-test',
  });
  const fresh = await (await request('/api/automation/notifications', { cookie: tenantC.cookie, headers: tenantC.headers })).json();
  assert.equal(fresh.unreadCount, 1);
});
