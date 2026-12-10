import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';
import { seedTrialSubscription } from './support/trial-subscription.js';

/**
 * HTTP-level Expense test (Phase 2 Step 8): categories (seeded defaults +
 * dealer-defined), POST /api/expenses (idempotent, server EXP number),
 * list filters (month/category/status), void-only correction (no delete),
 * dashboard month-expense wiring, the `expenses` report type, tenant
 * isolation, and role gates — through the real Express app.
 */
const password = 'correct horse battery staple';

let app;
let server;
let baseUrl;
let origin;
let auth;
let User;
let Business;
let BusinessMember;

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  [User, Business, BusinessMember] = await Promise.all([
    import('../src/modules/user.model.js').then((m) => m.default),
    import('../src/modules/business.model.js').then((m) => m.default),
    import('../src/modules/business-member.model.js').then((m) => m.default),
  ]);

  const portServer = http.createServer();
  await new Promise((resolve, reject) => portServer.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  baseUrl = origin;
  const config = {
    baseURL: origin,
    secret: 'test-secret-that-is-at-least-32-chars!!',
    allowedOrigins: [origin],
    production: false,
    environment: 'test',
    cookieSameSite: 'lax',
    trustedProxyHops: 0,
  };
  const mongoClient = mongoose.connection.getClient();
  auth = createBetterAuth({ db: mongoClient.db('gashisab_test'), mongoClient, config: { ...config, baseURL: origin } });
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
    for (const { name } of collections) {
      if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
    }
  }
  await disconnectTestDatabase();
});

const request = (path, { cookie, method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
  const outgoing = http.request(`${baseUrl}${path}`, {
    method,
    agent: false,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      origin,
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
  }, (incoming) => {
    const chunks = [];
    incoming.on('data', (chunk) => chunks.push(chunk));
    incoming.on('end', () => resolve({
      status: incoming.statusCode,
      headers: incoming.headers,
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
    accountId: createdUser.id,
    providerId: 'credential',
    userId: createdUser.id,
    password: await context.password.hash(password),
  });
  const loginRes = await request('/api/auth/sign-in/email', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
    headers: { 'x-gashisab-client-ip': `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}` },
  });
  assert.equal(loginRes.status, 200);
  return { user: await User.findById(createdUser.id), cookie: cookieFrom(loginRes), email };
};

const unique = (label) => `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const makeTenant = async (prefix) => {
  const { user, cookie } = await createAuthUser(prefix);
  const business = await Business.create({ name: unique('Dealer'), slug: unique('dealer').toLowerCase() });
  await BusinessMember.create({ businessId: business._id, userId: user._id, role: 'owner' });
  await seedTrialSubscription(business._id);
  return { user, cookie, business, headers: { 'x-business-id': String(business._id) } };
};

const getCategories = async (tenant, query = '') => {
  const res = await request(`/api/expense-categories${query}`, { cookie: tenant.cookie, headers: tenant.headers });
  assert.equal(res.status, 200);
  return (await res.json()).categories;
};
const categoryByName = (categories, name) => categories.find((c) => c.name === name);

const postExpense = (tenant, body, cookie = tenant.cookie) => request('/api/expenses', {
  method: 'POST', cookie, headers: tenant.headers, body: JSON.stringify(body),
});

let tenantA;
let tenantB;
let staffCookie;
let transportA;
let fuelA;
let expense1;

test('setup: tenants A + B, staff member on A', async () => {
  tenantA = await makeTenant('exp-a');
  tenantB = await makeTenant('exp-b');
  const staff = await createAuthUser('exp-staff');
  await BusinessMember.create({ businessId: tenantA.business._id, userId: staff.user._id, role: 'staff' });
  staffCookie = staff.cookie;
  assert.ok(tenantA.business._id && tenantB.business._id);
});

test('unauthenticated expense requests return 401; missing X-Business-Id returns 400', async () => {
  assert.equal((await request('/api/expenses')).status, 401);
  assert.equal((await request('/api/expenses', { method: 'POST', body: JSON.stringify({}) })).status, 401);
  assert.equal((await request('/api/expense-categories')).status, 401);
  const noTenant = await request('/api/expenses', { cookie: tenantA.cookie });
  assert.equal(noTenant.status, 400);
});

test('categories: starter defaults are seeded on first access', async () => {
  const categories = await getCategories(tenantA);
  const names = categories.map((c) => c.name).sort();
  assert.deepEqual(names, ['Fuel', 'Godown Rent', 'Miscellaneous', 'Staff', 'Transport', 'Utilities']);
  assert.ok(categories.every((c) => c.isDefault === true && c.status === 'active'));
  transportA = categoryByName(categories, 'Transport');
  fuelA = categoryByName(categories, 'Fuel');
  // second access does not duplicate the defaults
  const again = await getCategories(tenantA);
  assert.equal(again.length, 6);
});

test('categories: dealer-defined create + case-insensitive duplicate rejected', async () => {
  const created = await request('/api/expense-categories', {
    method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ name: 'Cylinder Delivery' }),
  });
  assert.equal(created.status, 201);
  const { category } = await created.json();
  assert.equal(category.isDefault, false);

  const dup = await request('/api/expense-categories', {
    method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ name: 'cylinder delivery' }),
  });
  assert.equal(dup.status, 409);
  const dupDefault = await request('/api/expense-categories', {
    method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ name: 'Transport' }),
  });
  assert.equal(dupDefault.status, 409);
});

test('create expense: 201, server EXP number, category name snapshot', async () => {
  const res = await postExpense(tenantA, {
    categoryId: String(transportA._id), amountPoisha: 15000, method: 'cash',
    note: 'Dhaka trip', idempotencyKey: 'exp-t1',
  });
  assert.equal(res.status, 201);
  expense1 = (await res.json()).expense;
  assert.match(expense1.expenseNumber, /^EXP-\d{6}$/);
  assert.equal(expense1.category, 'Transport');
  assert.equal(String(expense1.categoryId), String(transportA._id));
  assert.equal(expense1.amountPoisha, 15000);
  assert.equal(expense1.status, 'posted');
});

test('create expense: idempotent replay returns the same record; changed payload conflicts', async () => {
  const replay = await postExpense(tenantA, {
    categoryId: String(transportA._id), amountPoisha: 15000, method: 'cash',
    note: 'Dhaka trip', idempotencyKey: 'exp-t1',
  });
  assert.equal(replay.status, 201);
  assert.equal(String((await replay.json()).expense._id), String(expense1._id));

  const changed = await postExpense(tenantA, {
    categoryId: String(transportA._id), amountPoisha: 999, method: 'cash', idempotencyKey: 'exp-t1',
  });
  assert.equal(changed.status, 409);
});

test('create expense: validation battery', async () => {
  const base = { categoryId: String(transportA._id), amountPoisha: 1000, method: 'cash', idempotencyKey: 'exp-v' };
  assert.equal((await postExpense(tenantA, { ...base, amountPoisha: 0 })).status, 400);
  assert.equal((await postExpense(tenantA, { ...base, amountPoisha: -5 })).status, 400);
  assert.equal((await postExpense(tenantA, { ...base, amountPoisha: 12.5 })).status, 400);
  assert.equal((await postExpense(tenantA, { ...base, method: 'card' })).status, 400);
  assert.equal((await postExpense(tenantA, { ...base, expenseDate: 'not-a-date' })).status, 400);
  const noCategory = { ...base };
  delete noCategory.categoryId;
  assert.equal((await postExpense(tenantA, noCategory)).status, 400);
  assert.equal((await postExpense(tenantA, { ...base, categoryId: String(new mongoose.Types.ObjectId()) })).status, 404);
  const noKey = { ...base };
  delete noKey.idempotencyKey;
  assert.equal((await postExpense(tenantA, noKey)).status, 400);
});

test('list expenses: month + category filters and totals', async () => {
  const nov = await postExpense(tenantA, {
    categoryId: String(fuelA._id), amountPoisha: 8000, method: 'bkash',
    expenseDate: '2026-11-15T12:00:00.000Z', idempotencyKey: 'exp-nov',
  });
  assert.equal(nov.status, 201);
  const dec = await postExpense(tenantA, {
    categoryId: String(fuelA._id), amountPoisha: 6000, method: 'cash',
    expenseDate: '2026-12-01T12:00:00.000Z', idempotencyKey: 'exp-dec',
  });
  assert.equal(dec.status, 201);

  const all = await (await request('/api/expenses', { cookie: tenantA.cookie, headers: tenantA.headers })).json();
  assert.equal(all.total, 3);
  assert.equal(all.totalAmountPoisha, 29000);

  const november = await (await request('/api/expenses?month=2026-11', { cookie: tenantA.cookie, headers: tenantA.headers })).json();
  assert.equal(november.total, 1);
  assert.equal(november.totalAmountPoisha, 8000);
  assert.equal(november.expenses[0].category, 'Fuel');

  const fuel = await (await request(`/api/expenses?categoryId=${fuelA._id}`, { cookie: tenantA.cookie, headers: tenantA.headers })).json();
  assert.equal(fuel.total, 2);
  assert.equal(fuel.totalAmountPoisha, 14000);

  const badMonth = await request('/api/expenses?month=2026-13', { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal(badMonth.status, 400);
});

test('custom category expense, then deactivate blocks new expenses', async () => {
  const categories = await getCategories(tenantA);
  const custom = categoryByName(categories, 'Cylinder Delivery');
  const res = await postExpense(tenantA, {
    categoryId: String(custom._id), amountPoisha: 3000, method: 'cash', idempotencyKey: 'exp-custom',
  });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).expense.category, 'Cylinder Delivery');

  const deactivated = await request(`/api/expense-categories/${custom._id}/deactivate`, {
    method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers, body: JSON.stringify({}),
  });
  assert.equal(deactivated.status, 200);
  assert.equal((await deactivated.json()).category.status, 'inactive');

  const blocked = await postExpense(tenantA, {
    categoryId: String(custom._id), amountPoisha: 1000, method: 'cash', idempotencyKey: 'exp-custom-2',
  });
  assert.equal(blocked.status, 400);

  const activeOnly = await getCategories(tenantA);
  assert.equal(categoryByName(activeOnly, 'Cylinder Delivery'), undefined);
  const withInactive = await getCategories(tenantA, '?includeInactive=true');
  assert.equal(categoryByName(withInactive, 'Cylinder Delivery').status, 'inactive');
});

test('void: only correction path — record kept, second void conflicts, no DELETE route', async () => {
  const voided = await request(`/api/expenses/${expense1._id}/void`, {
    method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ reason: 'entered twice' }),
  });
  assert.equal(voided.status, 200);
  const { expense } = await voided.json();
  assert.equal(expense.status, 'voided');
  assert.equal(expense.voidReason, 'entered twice');
  assert.ok(expense.voidedAt && expense.voidedBy);

  const again = await request(`/api/expenses/${expense1._id}/void`, {
    method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers, body: JSON.stringify({}),
  });
  assert.equal(again.status, 409);

  const fetched = await request(`/api/expenses/${expense1._id}`, { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal(fetched.status, 200); // voided history is kept, never deleted

  const del = await request(`/api/expenses/${expense1._id}`, { method: 'DELETE', cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal(del.status, 404);

  const voidedList = await (await request('/api/expenses?status=voided', { cookie: tenantA.cookie, headers: tenantA.headers })).json();
  assert.equal(voidedList.total, 1);
  const postedList = await (await request('/api/expenses?status=posted', { cookie: tenantA.cookie, headers: tenantA.headers })).json();
  assert.equal(postedList.total, 3); // Nov fuel + Dec fuel + custom-category expense
});

test('tenant isolation: business B sees nothing of A', async () => {
  const bList = await (await request('/api/expenses', { cookie: tenantB.cookie, headers: tenantB.headers })).json();
  assert.equal(bList.total, 0);

  const bGet = await request(`/api/expenses/${expense1._id}`, { cookie: tenantB.cookie, headers: tenantB.headers });
  assert.equal(bGet.status, 404);

  const bCategories = await getCategories(tenantB);
  assert.equal(categoryByName(bCategories, 'Cylinder Delivery'), undefined); // A's custom category not visible
  const bTransport = categoryByName(bCategories, 'Transport');
  assert.ok(bTransport);
  assert.notEqual(String(bTransport._id), String(transportA._id)); // B got its OWN seeded defaults

  const bCreate = await postExpense(tenantB, {
    categoryId: String(transportA._id), amountPoisha: 1000, method: 'cash', idempotencyKey: 'exp-b-cross',
  });
  assert.equal(bCreate.status, 404); // A's category is not found under B

  const bVoid = await request(`/api/expenses/${expense1._id}/void`, {
    method: 'POST', cookie: tenantB.cookie, headers: tenantB.headers, body: JSON.stringify({}),
  });
  assert.equal(bVoid.status, 404);
});

test('role gate: staff can neither read nor write expenses', async () => {
  const read = await request('/api/expenses', { cookie: staffCookie, headers: tenantA.headers });
  assert.equal(read.status, 403);
  const write = await postExpense(tenantA, {
    categoryId: String(transportA._id), amountPoisha: 1000, method: 'cash', idempotencyKey: 'exp-staff',
  }, staffCookie);
  assert.equal(write.status, 403);
});

test('dashboard month expense + expenses report reflect posted-only totals', async () => {
  const tenantC = await makeTenant('exp-c');
  const categories = await getCategories(tenantC);
  const transport = categoryByName(categories, 'Transport');
  const fuel = categoryByName(categories, 'Fuel');

  const kept = await postExpense(tenantC, {
    categoryId: String(transport._id), amountPoisha: 5000, method: 'cash',
    expenseDate: new Date().toISOString(), idempotencyKey: 'exp-c-1',
  });
  assert.equal(kept.status, 201);
  const mistake = await postExpense(tenantC, {
    categoryId: String(fuel._id), amountPoisha: 7000, method: 'cash',
    expenseDate: new Date().toISOString(), idempotencyKey: 'exp-c-2',
  });
  assert.equal(mistake.status, 201);
  const mistakeId = (await mistake.json()).expense._id;
  const voidRes = await request(`/api/expenses/${mistakeId}/void`, {
    method: 'POST', cookie: tenantC.cookie, headers: tenantC.headers, body: JSON.stringify({ reason: 'wrong amount' }),
  });
  assert.equal(voidRes.status, 200);

  const dashRes = await request('/api/reports/dashboard', { cookie: tenantC.cookie, headers: tenantC.headers });
  assert.equal(dashRes.status, 200);
  const { dashboard } = await dashRes.json();
  assert.equal(dashboard.month.expensePoisha, 5000); // voided 7000 excluded
  assert.equal(dashboard.month.expenseNote, undefined);

  const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const reportRes = await request(`/api/reports/expenses?from=${from}&to=${to}`, {
    cookie: tenantC.cookie, headers: tenantC.headers,
  });
  assert.equal(reportRes.status, 200);
  const { report } = await reportRes.json();
  assert.equal(report.totals.count, 1);
  assert.equal(report.totals.totalAmountPoisha, 5000);
  assert.deepEqual(report.totals.byCategory, [{ category: 'Transport', count: 1, amountPoisha: 5000 }]);
});
