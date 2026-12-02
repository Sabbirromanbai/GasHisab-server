import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * Expiry enforcement (owner policy, no grace period): when a business's
 * subscription period has ENDED (expired) or an admin CANCELLED it,
 * every tenant MODULE route (reads and writes) answers 403
 * SUBSCRIPTION_INACTIVE with the status in the body. The billing path
 * stays open — GET /api/subscription, checkout, claim submit,
 * cancel-request — and an admin extend restores module access at once.
 * A business with no subscription row at all is locked too ('none').
 */
const password = 'correct horse battery staple';

let server;
let baseUrl;
let origin;
let auth;
let User;
let Business;
let BusinessMember;
let Subscription;

const stubGateway = {
  isConfigured: () => true,
  createCharge: async () => ({ paymentUrl: 'https://pay.example.test/checkout/x' }),
  verifyPayment: async () => ({ status: 'PENDING' }),
};

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  [User, Business, BusinessMember, Subscription] = await Promise.all([
    import('../src/modules/user.model.js').then((m) => m.default),
    import('../src/modules/business.model.js').then((m) => m.default),
    import('../src/modules/business-member.model.js').then((m) => m.default),
    import('../src/modules/subscription.model.js').then((m) => m.default),
  ]);

  const portServer = http.createServer();
  await new Promise((resolve, reject) => portServer.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  baseUrl = origin;
  const config = {
    baseURL: origin,
    secret: 'enforcement-test-secret-enforcement-test',
    allowedOrigins: [origin],
    production: false,
    environment: 'test',
    cookieSameSite: 'lax',
    trustedProxyHops: 0,
  };
  const mongoClient = mongoose.connection.getClient();
  auth = createBetterAuth({ db: mongoClient.db('gashisab_test'), mongoClient, config: { ...config, baseURL: origin } });
  const app = (await import('../src/app.js')).createApp({ auth, config: { ...config, uddoktapayClient: stubGateway } });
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
    headers: { 'x-gashisab-client-ip': `10.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}` },
  });
  assert.equal(loginRes.status, 200);
  return { user: await User.findById(createdUser.id), cookie: cookieFrom(loginRes), email };
};

const unique = (label) => `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const DAY = 24 * 60 * 60 * 1000;

let owner;
let tenant;
let adminUser;

test('setup: owner + trial business via API; super-admin', async () => {
  owner = await createAuthUser('lock-owner');
  const created = await request('/api/businesses', {
    method: 'POST', cookie: owner.cookie,
    body: JSON.stringify({ name: unique('Lock Dealer') }),
  });
  assert.equal(created.status, 201);
  const business = (await created.json()).business;
  tenant = { businessId: String(business._id), headers: { 'x-business-id': String(business._id) } };

  adminUser = await createAuthUser('lock-admin');
  await User.updateOne({ _id: adminUser.user._id }, { $set: { platformRole: 'super_admin' } });
});

test('trial business: module routes are open (spot-check reads)', async () => {
  assert.equal((await request('/api/customers', { cookie: owner.cookie, headers: tenant.headers })).status, 200);
  assert.equal((await request('/api/reports/dashboard', { cookie: owner.cookie, headers: tenant.headers })).status, 200);
  assert.equal((await request('/api/sales', { cookie: owner.cookie, headers: tenant.headers })).status, 200);
});

test('expired business: module GET + POST are 403 SUBSCRIPTION_INACTIVE; billing path stays open', async () => {
  const past = new Date(Date.now() - DAY);
  await Subscription.updateOne(
    { businessId: tenant.businessId },
    { $set: { currentPeriodStart: new Date(Date.now() - 40 * DAY), currentPeriodEnd: past } },
  );

  const get = await request('/api/customers', { cookie: owner.cookie, headers: tenant.headers });
  assert.equal(get.status, 403);
  const getBody = await get.json();
  assert.equal(getBody.code, 'SUBSCRIPTION_INACTIVE');
  assert.equal(getBody.subscriptionStatus, 'expired');

  const post = await request('/api/customers', {
    method: 'POST', cookie: owner.cookie, headers: tenant.headers,
    body: JSON.stringify({ name: 'Locked Customer' }),
  });
  assert.equal(post.status, 403);
  assert.equal((await post.json()).code, 'SUBSCRIPTION_INACTIVE');

  const dashboard = await request('/api/reports/dashboard', { cookie: owner.cookie, headers: tenant.headers });
  assert.equal(dashboard.status, 403);
  assert.equal((await dashboard.json()).code, 'SUBSCRIPTION_INACTIVE');

  // The billing path is fully usable while locked.
  const sub = await request('/api/subscription', { cookie: owner.cookie, headers: tenant.headers });
  assert.equal(sub.status, 200);
  assert.equal((await sub.json()).subscription.status, 'expired');
  assert.equal((await request('/api/subscription/payments', { cookie: owner.cookie, headers: tenant.headers })).status, 200);

  const checkout = await request('/api/subscription/checkout', {
    method: 'POST', cookie: owner.cookie, headers: tenant.headers,
    body: JSON.stringify({ months: 1 }),
  });
  assert.equal(checkout.status, 201);

  const claim = await request('/api/subscription/claims', {
    method: 'POST', cookie: owner.cookie, headers: tenant.headers,
    body: JSON.stringify({ months: 1, method: 'bkash', payerName: 'Locked Dealer', trxId: 'LOCK123456', senderNumber: '01712345678' }),
  });
  assert.equal(claim.status, 201);

  // Business list/switching stays open too.
  assert.equal((await request('/api/businesses', { cookie: owner.cookie })).status, 200);
});

test('admin extend restores module access immediately', async () => {
  const extend = await request(`/api/admin/subscriptions/${tenant.businessId}/extend`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({ months: 1 }),
  });
  assert.equal(extend.status, 200);
  assert.equal((await extend.json()).subscription.status, 'active');
  assert.equal((await request('/api/customers', { cookie: owner.cookie, headers: tenant.headers })).status, 200);
  assert.equal((await request('/api/reports/dashboard', { cookie: owner.cookie, headers: tenant.headers })).status, 200);
});

test('admin-cancelled business: same lock, status reported as cancelled', async () => {
  const cancel = await request(`/api/admin/dealers/${tenant.businessId}/subscription/cancel`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(cancel.status, 200);

  const get = await request('/api/customers', { cookie: owner.cookie, headers: tenant.headers });
  assert.equal(get.status, 403);
  const body = await get.json();
  assert.equal(body.code, 'SUBSCRIPTION_INACTIVE');
  assert.equal(body.subscriptionStatus, 'cancelled');

  const sub = await request('/api/subscription', { cookie: owner.cookie, headers: tenant.headers });
  assert.equal(sub.status, 200);
  assert.equal((await sub.json()).subscription.status, 'cancelled');

  // Admin routes are unaffected by the dealer's lock.
  assert.equal((await request('/api/admin/overview', { cookie: adminUser.cookie })).status, 200);
});

test('business with NO subscription row is locked too (never fails open)', async () => {
  const orphanOwner = await createAuthUser('lock-orphan');
  const business = await Business.create({ name: unique('NoSub'), slug: unique('no-sub').toLowerCase(), status: 'active' });
  await BusinessMember.create({ businessId: business._id, userId: orphanOwner.user._id, role: 'owner', status: 'active' });
  const headers = { 'x-business-id': String(business._id) };
  assert.equal(await Subscription.countDocuments({ businessId: business._id }), 0);

  const get = await request('/api/customers', { cookie: orphanOwner.cookie, headers });
  assert.equal(get.status, 403);
  const body = await get.json();
  assert.equal(body.code, 'SUBSCRIPTION_INACTIVE');
  assert.equal(body.subscriptionStatus, 'none');

  // The subscription read backfills the trial — and access opens.
  const sub = await request('/api/subscription', { cookie: orphanOwner.cookie, headers });
  assert.equal(sub.status, 200);
  assert.equal((await sub.json()).subscription.status, 'trial');
  assert.equal((await request('/api/customers', { cookie: orphanOwner.cookie, headers })).status, 200);
});
