import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';
import { seedTrialSubscription } from './support/trial-subscription.js';

/**
 * Van Load / Delivery Trip (ভ্যান হিসাব): load deducts full stock,
 * close returns full+empty and computes sold / empty mismatch / cash
 * mismatch, double-close blocked, staff own-trip only, tenant isolation.
 */
const ownerPassword = 'correct horse battery staple';
const staffPassword = 'salesman-secret-123';

let server; let baseUrl; let origin; let auth;
let User; let Business; let BusinessMember; let Product; let Stock;
let owner; let business; let headers; let product; let product2;
let staffId; let staffCookie; let staff2Cookie;
let tripId;

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  [User, Business, BusinessMember, Product, Stock] = await Promise.all([
    import('../src/modules/user.model.js').then((m) => m.default),
    import('../src/modules/business.model.js').then((m) => m.default),
    import('../src/modules/business-member.model.js').then((m) => m.default),
    import('../src/modules/product.model.js').then((m) => m.default),
    import('../src/modules/stock.model.js').then((m) => m.default),
  ]);
  const portServer = http.createServer();
  await new Promise((resolve, reject) => portServer.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  baseUrl = origin;
  const config = {
    baseURL: origin,
    secret: randomBytes(32).toString('hex'),
    allowedOrigins: [origin],
    production: false,
    environment: 'test',
    cookieSameSite: 'lax',
    trustedProxyHops: 0,
  };
  const mongoClient = mongoose.connection.getClient();
  auth = createBetterAuth({ db: mongoClient.db('gashisab_test'), mongoClient, config });
  const app = (await import('../src/app.js')).createApp({ auth, config });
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

const request = (path, { cookie, method = 'GET', body, headers: extra = {} } = {}) => new Promise((resolve, reject) => {
  const outgoing = http.request(`${baseUrl}${path}`, {
    method, agent: false,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), origin, ...(cookie ? { cookie } : {}), ...extra },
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

const signIn = (email, password) => request('/api/auth/sign-in/email', {
  method: 'POST',
  body: JSON.stringify({ email, password }),
  headers: { 'x-gashisab-client-ip': `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}` },
});

const stockOf = async (productId) => Stock.findOne({ businessId: business._id, productId, warehouseId: null }).lean();

test('setup: owner, business, products+stock, two staff', async () => {
  const context = await auth.$context;
  const email = `owner-${randomBytes(8).toString('hex')}@example.test`;
  const createdUser = await context.internalAdapter.createUser(
    { name: 'Dealer Owner', email, emailVerified: false, status: 'active' },
    { method: 'email-password' },
  );
  await context.internalAdapter.createAccount({
    accountId: createdUser.id, providerId: 'credential', userId: createdUser.id,
    password: await context.password.hash(ownerPassword),
  });
  const loginRes = await signIn(email, ownerPassword);
  assert.equal(loginRes.status, 200);
  owner = { user: await User.findById(createdUser.id), cookie: cookieFrom(loginRes) };

  business = await Business.create({ name: 'Van Test LPG', slug: `van-test-${Date.now()}`, status: 'active' });
  await BusinessMember.create({ businessId: business._id, userId: owner.user._id, role: 'owner', status: 'active' });
  await seedTrialSubscription(business._id);
  headers = { 'x-business-id': String(business._id) };

  product = await Product.create({
    businessId: business._id, kind: 'lpg_cylinder', brand: 'beximco', cylinderSizeKg: 12,
    purchasePrice: 100000, sellingPrice: 150000, status: 'active',
  });
  product2 = await Product.create({
    businessId: business._id, kind: 'lpg_cylinder', brand: 'jamuna', cylinderSizeKg: 12,
    purchasePrice: 100000, sellingPrice: 140000, status: 'active',
  });
  await Stock.create({ businessId: business._id, productId: product._id, warehouseId: null, fullQty: 120, emptyQty: 5, newQty: 0 });
  await Stock.create({ businessId: business._id, productId: product2._id, warehouseId: null, fullQty: 10, emptyQty: 0, newQty: 0 });

  for (const [name, setCookie] of [['Rahim Salesman', (c) => { staffCookie = c; }], ['Karim Driver', (c) => { staff2Cookie = c; }]]) {
    const staffEmail = `staff-${randomBytes(8).toString('hex')}@example.test`;
    const created = await request('/api/businesses/staff', {
      method: 'POST', cookie: owner.cookie, headers,
      body: JSON.stringify({ name, email: staffEmail, password: staffPassword }),
    });
    assert.equal(created.status, 201);
    if (name.startsWith('Rahim')) staffId = (await created.json()).staff.userId;
    const login = await signIn(staffEmail, staffPassword);
    assert.equal(login.status, 200);
    setCookie(cookieFrom(login));
  }
});

test('owner loads van for staff: 100 full deducted from godown', async () => {
  const res = await request('/api/delivery-trips', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({
      staffUserId: staffId,
      items: [{ productId: String(product._id), loadedQty: 100 }],
      idempotencyKey: 'van-load-1',
    }),
  });
  assert.equal(res.status, 201);
  const { trip } = await res.json();
  tripId = trip._id;
  assert.equal(trip.status, 'open');
  assert.equal(trip.driverName, 'Rahim Salesman');
  assert.equal(trip.summary.totalLoaded, 100);
  assert.equal((await stockOf(product._id)).fullQty, 20);

  // Idempotent replay: no double deduction.
  const replay = await request('/api/delivery-trips', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ staffUserId: staffId, items: [{ productId: String(product._id), loadedQty: 100 }], idempotencyKey: 'van-load-1' }),
  });
  assert.equal(replay.status, 200);
  assert.equal((await stockOf(product._id)).fullQty, 20);
});

test('load beyond stock is blocked; negative/zero qty blocked', async () => {
  const tooMuch = await request('/api/delivery-trips', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ driverName: 'X', items: [{ productId: String(product._id), loadedQty: 21 }], idempotencyKey: 'van-load-2' }),
  });
  assert.equal(tooMuch.status, 409);
  const zero = await request('/api/delivery-trips', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ driverName: 'X', items: [{ productId: String(product._id), loadedQty: 0 }], idempotencyKey: 'van-load-3' }),
  });
  assert.equal(zero.status, 400);
  assert.equal((await stockOf(product._id)).fullQty, 20);
});

test('other staff cannot see or close Rahim trip; Rahim can', async () => {
  const list = await request('/api/delivery-trips', { cookie: staff2Cookie, headers });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).trips.length, 0);

  const closeByOther = await request(`/api/delivery-trips/${tripId}/close`, {
    method: 'POST', cookie: staff2Cookie, headers,
    body: JSON.stringify({ items: [{ productId: String(product._id), returnedFullQty: 30, emptyReturnedQty: 68 }], cashCollectedPoisha: 0 }),
  });
  assert.equal(closeByOther.status, 404);

  const ownList = await request('/api/delivery-trips', { cookie: staffCookie, headers });
  assert.equal((await ownList.json()).trips.length, 1);
});

test('close: sold=70, empty short 2, cash short — stock credited back', async () => {
  // Loaded 100, returned full 30 -> sold 70. Empty back 68 -> 2 short.
  // Expected 70 x ৳1500 = ৳105,000. Due ৳3,000 + খরচ ৳1,000 ->
  // জমা দেওয়ার টাকা ৳101,000. Cash ৳100,000 -> ৳1,000 short.
  const res = await request(`/api/delivery-trips/${tripId}/close`, {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({
      items: [{ productId: String(product._id), returnedFullQty: 30, emptyReturnedQty: 68 }],
      cashCollectedPoisha: 10000000, dueGivenPoisha: 300000,
      expenses: [
        { kind: 'transport', amountPoisha: 80000, note: 'van vara' },
        { kind: 'food', amountPoisha: 20000 },
        { kind: 'other', amountPoisha: 0 },
      ],
      idempotencyKey: 'van-close-1',
    }),
  });
  assert.equal(res.status, 200);
  const { trip } = await res.json();
  assert.equal(trip.status, 'closed');
  assert.equal(trip.summary.totalSold, 70);
  assert.equal(trip.summary.totalEmptyReturned, 68);
  assert.equal(trip.emptyDifferenceQty, -2);
  assert.equal(trip.expectedAmountPoisha, 10500000);
  assert.equal(trip.totalExpensePoisha, 100000);
  assert.equal(trip.expectedDepositPoisha, 10100000);
  assert.equal(trip.cashDifferencePoisha, -100000);
  assert.equal(trip.expenses.length, 2);
  assert.equal(trip.expensePostedToMain, false);
  const stock = await stockOf(product._id);
  assert.equal(stock.fullQty, 50); // 20 + 30 back
  assert.equal(stock.emptyQty, 73); // 5 + 68
});

test('double-close blocked; same-key replay returns closed trip', async () => {
  const again = await request(`/api/delivery-trips/${tripId}/close`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ items: [{ productId: String(product._id), returnedFullQty: 30, emptyReturnedQty: 68 }], cashCollectedPoisha: 0 }),
  });
  assert.equal(again.status, 409);
  const replay = await request(`/api/delivery-trips/${tripId}/close`, {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({
      items: [{ productId: String(product._id), returnedFullQty: 30, emptyReturnedQty: 68 }],
      cashCollectedPoisha: 10000000, dueGivenPoisha: 300000, idempotencyKey: 'van-close-1',
    }),
  });
  assert.equal(replay.status, 200);
  assert.equal((await stockOf(product._id)).fullQty, 50); // no double credit
});

test('returnedFull > loaded blocked; cancel returns load; staff self-load', async () => {
  const load = await request('/api/delivery-trips', {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({ items: [{ productId: String(product2._id), loadedQty: 10 }], idempotencyKey: 'van-load-4' }),
  });
  assert.equal(load.status, 201);
  const { trip } = await load.json();
  assert.equal(trip.driverName, 'Rahim Salesman'); // staff forced to self
  assert.equal((await stockOf(product2._id)).fullQty, 0);

  const badClose = await request(`/api/delivery-trips/${trip._id}/close`, {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({ items: [{ productId: String(product2._id), returnedFullQty: 11, emptyReturnedQty: 0 }] }),
  });
  assert.equal(badClose.status, 400);

  const cancel = await request(`/api/delivery-trips/${trip._id}/cancel`, {
    method: 'POST', cookie: staffCookie, headers, body: JSON.stringify({}),
  });
  assert.equal(cancel.status, 200);
  assert.equal((await stockOf(product2._id)).fullQty, 10);
});

test('owner list + today summary; other business isolation', async () => {
  const list = await request('/api/delivery-trips', { cookie: owner.cookie, headers });
  assert.equal(list.status, 200);
  const { trips, today } = await list.json();
  assert.equal(trips.length, 2);
  assert.equal(today.loaded, 100); // cancelled trip excluded
  assert.equal(today.sold, 70);
  assert.equal(today.emptyBack, 68);
  assert.equal(today.open, 0);
  assert.equal(today.expensePoisha, 100000);

  // খরচ NOT auto-added: dealer did not say হ্যাঁ, so main Expenses has
  // no ভ্যান খরচ rows — খরচ lives only on the trip record.
  const exp = await request('/api/expenses?limit=50', { cookie: owner.cookie, headers });
  assert.equal(exp.status, 200);
  const expBody = await exp.json();
  const vanExpenses = (expBody.items ?? expBody.expenses ?? []).filter((e) => e.category === 'ভ্যান খরচ');
  assert.equal(vanExpenses.length, 0);

  // A different business header is denied by tenant guard.
  const foreign = await request('/api/delivery-trips', {
    cookie: owner.cookie, headers: { 'x-business-id': String(new mongoose.Types.ObjectId()) },
  });
  assert.equal(foreign.status, 403);
});

test('dealer says হ্যাঁ: খরচ posted to main Expenses (ভ্যান খরচ)', async () => {
  const load = await request('/api/delivery-trips', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ driverName: 'Karim Driver', items: [{ productId: String(product2._id), loadedQty: 5 }], idempotencyKey: 'van-load-5' }),
  });
  assert.equal(load.status, 201);
  const { trip } = await load.json();
  const close = await request(`/api/delivery-trips/${trip._id}/close`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({
      items: [{ productId: String(product2._id), returnedFullQty: 1, emptyReturnedQty: 4 }],
      cashCollectedPoisha: 4 * 140000 - 50000, dueGivenPoisha: 0,
      expenses: [{ kind: 'transport', amountPoisha: 50000 }],
      addExpenseToMain: true,
      idempotencyKey: 'van-close-2',
    }),
  });
  assert.equal(close.status, 200);
  const closed = (await close.json()).trip;
  assert.equal(closed.expensePostedToMain, true);
  assert.equal(closed.cashDifferencePoisha, 0);

  const exp = await request('/api/expenses?limit=50', { cookie: owner.cookie, headers });
  const expBody = await exp.json();
  const vanExpenses = (expBody.items ?? expBody.expenses ?? []).filter((e) => e.category === 'ভ্যান খরচ');
  assert.equal(vanExpenses.length, 1);
  assert.equal(vanExpenses[0].amountPoisha, 50000);
});
