import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createAuthConfig, createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * Live-functionality gate test: public sign-up (AUTH_SIGNUP_ENABLED=true)
 * -> sign-in -> POST /api/businesses with contact phone
 * -> GET /api/reports/dashboard zeros for the brand-new tenant.
 * Mirrors the frontend flow: authClient.signUp.email({ email, password, name })
 * followed by POST /api/businesses { name, contact: { phone, email } }.
 */
const password = 'correct horse battery staple';
const email = `signup-${randomBytes(8).toString('hex')}@example.test`;
const phone = '+8801712345678';

let app;
let server;
let baseUrl;
let origin;
let auth;
let User;
let Business;
let BusinessMember;
let sessionCookie;
let businessId;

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

  const config = createAuthConfig({
    BETTER_AUTH_SECRET: 's'.repeat(40),
    BETTER_AUTH_URL: origin,
    AUTH_ALLOWED_ORIGINS: origin,
    NODE_ENV: 'test',
    AUTH_SIGNUP_ENABLED: 'true',
  });
  assert.equal(config.signUpEnabled, true);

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

test('sign-up gate config: default closed, explicit true opens, typos fail closed', () => {
  const base = {
    BETTER_AUTH_SECRET: 's'.repeat(40),
    BETTER_AUTH_URL: 'http://127.0.0.1:3001',
    NODE_ENV: 'test',
  };
  assert.equal(createAuthConfig(base).signUpEnabled, false);
  assert.equal(createAuthConfig({ ...base, AUTH_SIGNUP_ENABLED: 'false' }).signUpEnabled, false);
  assert.equal(createAuthConfig({ ...base, AUTH_SIGNUP_ENABLED: 'true' }).signUpEnabled, true);
  assert.throws(() => createAuthConfig({ ...base, AUTH_SIGNUP_ENABLED: 'yes' }), /AUTH_SIGNUP_ENABLED must be/);
});

test('public sign-up creates an active, non-privileged user and a session', async () => {
  const signUp = await request('/api/auth/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({ name: 'Signup Dealer', email, password, platformRole: 'admin' }),
  });
  assert.equal(signUp.status, 200);
  const body = await signUp.json();
  assert.equal(body.user.email, email);
  assert.ok(cookieFrom(signUp), 'sign-up should start a session');

  const user = await User.findOne({ email });
  assert.ok(user);
  assert.equal(user.status, 'active');
  // input:false fields can never be self-assigned through sign-up.
  assert.equal(user.platformRole, 'none');
});

test('password policy 12-128 is enforced on sign-up', async () => {
  const weak = await request('/api/auth/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({ name: 'Weak', email: `weak-${randomBytes(4).toString('hex')}@example.test`, password: 'short' }),
  });
  assert.ok(weak.status >= 400);
});

test('sign-in works for the signed-up user', async () => {
  const login = await request('/api/auth/sign-in/email', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200);
  sessionCookie = cookieFrom(login);
  assert.ok(sessionCookie);
});

test('POST /api/businesses stores the contact phone and owner membership', async () => {
  const created = await request('/api/businesses', {
    method: 'POST',
    cookie: sessionCookie,
    body: JSON.stringify({ name: 'Signup Dealer LPG', contact: { phone, email } }),
  });
  assert.equal(created.status, 201);
  const { business } = await created.json();
  businessId = business._id ?? business.id;
  assert.ok(businessId);
  assert.equal(business.contact.phone, phone);
  assert.equal(business.contact.email, email);

  const stored = await Business.findById(businessId);
  assert.equal(stored.contact.phone, phone);
  const membership = await BusinessMember.findOne({ businessId: stored._id });
  assert.ok(membership);
  assert.equal(membership.role, 'owner');
  assert.equal(String(membership.userId), String((await User.findOne({ email }))._id));
});

test('GET /api/reports/dashboard returns zeros for the new tenant', async () => {
  const res = await request('/api/reports/dashboard', {
    cookie: sessionCookie,
    headers: { 'x-business-id': String(businessId) },
  });
  assert.equal(res.status, 200);
  const { dashboard } = await res.json();
  assert.equal(dashboard.today.sales.count, 0);
  assert.equal(dashboard.today.sales.totalPoisha, 0);
  assert.equal(dashboard.today.refill.receiptCount, 0);
  assert.equal(dashboard.customerDue.outstandingDuePoisha, 0);
  assert.equal(dashboard.supplierDue.purchaseDuePoisha, 0);
  assert.equal(dashboard.supplierDue.refillCreditPoisha, 0);
  assert.equal(dashboard.stock.fullQty, 0);
  assert.equal(dashboard.stock.newQty, 0);
  assert.equal(dashboard.month.incomePoisha, 0);
  assert.equal(dashboard.month.expensePoisha, 0); // Step 8 present: real zero total
});

test('dashboard without X-Business-Id is rejected', async () => {
  const res = await request('/api/reports/dashboard', { cookie: sessionCookie });
  assert.equal(res.status, 400);
});
