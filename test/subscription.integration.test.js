import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { createUddoktaPayClient } from '../src/modules/uddoktapay.client.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * HTTP-level Subscription & Billing test: trial-on-business-create (free
 * first month), checkout amount mapping for 1/6/12 months with the
 * UddoktaPay client stubbed at the service boundary (no network), 503
 * when unconfigured, webhook verify-then-complete + idempotent replay,
 * unverified/failed/mismatched webhooks never extend, super-admin manual
 * extension (dealer 403), tenant isolation, and lazy expiry — through the
 * real Express app. A second test block exercises the REAL UddoktaPay
 * client against a stubbed fetch to pin the documented wire shape.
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
let Subscription;
let SubscriptionPayment;

// Mutable stub gateway: tests set `verifyResult` before each webhook call.
const stubGateway = {
  charges: [],
  verifyCalls: [],
  verifyResult: null,
  isConfigured: () => true,
  createCharge: async (args) => {
    stubGateway.charges.push(args);
    return { paymentUrl: `https://pay.example.test/checkout/${stubGateway.charges.length}` };
  },
  verifyPayment: async (invoiceId) => {
    stubGateway.verifyCalls.push(invoiceId);
    return typeof stubGateway.verifyResult === 'function'
      ? stubGateway.verifyResult(invoiceId)
      : stubGateway.verifyResult;
  },
};

const buildServer = async (configOverrides = {}) => {
  const portServer = http.createServer();
  await new Promise((resolve, reject) => portServer.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  const srvOrigin = `http://127.0.0.1:${port}`;
  const config = {
    baseURL: srvOrigin,
    secret: 'subscription-test-secret-subscription-test',
    allowedOrigins: [srvOrigin],
    production: false,
    environment: 'test',
    cookieSameSite: 'lax',
    trustedProxyHops: 0,
    ...configOverrides,
  };
  const srvApp = (await import('../src/app.js')).createApp({ auth, config });
  const srv = srvApp.listen(port, '127.0.0.1');
  await new Promise((resolve, reject) => srv.once('listening', resolve).once('error', reject));
  return { srv, srvOrigin };
};

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  [User, Business, BusinessMember, Subscription, SubscriptionPayment] = await Promise.all([
    import('../src/modules/user.model.js').then((m) => m.default),
    import('../src/modules/business.model.js').then((m) => m.default),
    import('../src/modules/business-member.model.js').then((m) => m.default),
    import('../src/modules/subscription.model.js').then((m) => m.default),
    import('../src/modules/subscription-payment.model.js').then((m) => m.default),
  ]);

  const portServer = http.createServer();
  await new Promise((resolve, reject) => portServer.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  baseUrl = origin;
  const config = {
    baseURL: origin,
    secret: 'subscription-test-secret-subscription-test',
    allowedOrigins: [origin],
    production: false,
    environment: 'test',
    cookieSameSite: 'lax',
    trustedProxyHops: 0,
  };
  const mongoClient = mongoose.connection.getClient();
  auth = createBetterAuth({ db: mongoClient.db('gashisab_test'), mongoClient, config: { ...config, baseURL: origin } });
  app = (await import('../src/app.js')).createApp({ auth, config: { ...config, uddoktapayClient: stubGateway } });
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

const request = (path, { cookie, method = 'GET', body, headers = {}, base = baseUrl } = {}) => new Promise((resolve, reject) => {
  const outgoing = http.request(`${base}${path}`, {
    method,
    agent: false,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(base === baseUrl ? { origin } : { origin: base }),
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

const DAY = 24 * 60 * 60 * 1000;
const daysBetween = (a, b) => (new Date(b).getTime() - new Date(a).getTime()) / DAY;

let ownerA;
let tenantA; // { businessId, headers }
let tenantB;
let staffCookieA;
let adminUser;

test('setup: owner creates business A via API; tenant B via models; staff on A; super-admin user', async () => {
  ownerA = await createAuthUser('sub-owner-a');
  const created = await request('/api/businesses', {
    method: 'POST', cookie: ownerA.cookie,
    body: JSON.stringify({ name: unique('Dealer A') }),
  });
  assert.equal(created.status, 201);
  const business = (await created.json()).business;
  tenantA = { businessId: String(business._id), headers: { 'x-business-id': String(business._id) } };

  const b = await createAuthUser('sub-owner-b');
  const businessB = await Business.create({ name: unique('Dealer B'), slug: unique('dealer-b').toLowerCase() });
  await BusinessMember.create({ businessId: businessB._id, userId: b.user._id, role: 'owner' });
  tenantB = { cookie: b.cookie, businessId: String(businessB._id), headers: { 'x-business-id': String(businessB._id) } };

  const staff = await createAuthUser('sub-staff-a');
  await BusinessMember.create({ businessId: tenantA.businessId, userId: staff.user._id, role: 'staff' });
  staffCookieA = staff.cookie;

  adminUser = await createAuthUser('sub-admin');
  await User.updateOne({ _id: adminUser.user._id }, { $set: { platformRole: 'super_admin' } });
});

test('business creation creates a trial subscription: free first month', async () => {
  const row = await Subscription.findOne({ businessId: tenantA.businessId }).lean();
  assert.ok(row, 'subscription row exists');
  assert.equal(row.status, 'trial');
  const span = daysBetween(row.currentPeriodStart, row.currentPeriodEnd);
  assert.ok(span >= 27 && span <= 32, `trial span ${span} days ≈ 1 calendar month`);
  assert.equal(new Date(row.trialEndsAt).getTime(), new Date(row.currentPeriodEnd).getTime());

  const res = await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers });
  assert.equal(res.status, 200);
  const { subscription } = await res.json();
  assert.equal(subscription.status, 'trial');
  assert.equal(subscription.isTrial, true);
  assert.ok(subscription.daysLeft >= 27 && subscription.daysLeft <= 31);
  assert.ok(subscription.startedAt);
});

test('subscription reads: unauthenticated 401, cross-tenant 403', async () => {
  assert.equal((await request('/api/subscription')).status, 401);
  assert.equal((await request('/api/subscription/payments')).status, 401);
  const cross = await request('/api/subscription', { cookie: tenantB.cookie, headers: tenantA.headers });
  assert.equal(cross.status, 403);
  const crossPayments = await request('/api/subscription/payments', { cookie: tenantB.cookie, headers: tenantA.headers });
  assert.equal(crossPayments.status, 403);
  // Tenant B backfills its own (model-created business) subscription.
  const own = await request('/api/subscription', { cookie: tenantB.cookie, headers: tenantB.headers });
  assert.equal(own.status, 200);
  assert.equal((await own.json()).subscription.status, 'trial');
});

let checkout1;
test('checkout: amount mapping for 1 month comes from server config', async () => {
  const res = await request('/api/subscription/checkout', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ months: 1 }),
  });
  assert.equal(res.status, 201);
  checkout1 = await res.json();
  assert.equal(checkout1.amountPoisha, 49900);
  assert.match(checkout1.transactionId, /^sub_[a-f0-9]+$/);
  assert.ok(checkout1.paymentUrl.startsWith('https://pay.example.test/'));
  // The gateway was asked for exactly the server-priced amount + our id.
  const charge = stubGateway.charges.at(-1);
  assert.equal(charge.amountPoisha, 49900);
  assert.equal(charge.metadata.transaction_id, checkout1.transactionId);
  assert.equal(charge.metadata.business_id, tenantA.businessId);
});

test('checkout: staff cannot check out (403); invalid months 400', async () => {
  const staffRes = await request('/api/subscription/checkout', {
    method: 'POST', cookie: staffCookieA, headers: tenantA.headers,
    body: JSON.stringify({ months: 1 }),
  });
  assert.equal(staffRes.status, 403);
  const bad = await request('/api/subscription/checkout', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ months: 3 }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'INVALID_SUBSCRIPTION_MONTHS');
});

test('webhook: verified COMPLETED extends the subscription (trial -> active)', async () => {
  const before = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  stubGateway.verifyResult = {
    status: 'COMPLETED', amount: '499.00', chargedAmount: '499.00', fee: '0.00',
    invoiceId: 'inv-100', paymentMethod: 'bKash',
    metadata: { transaction_id: checkout1.transactionId },
  };
  const res = await request('/api/subscription/webhook', {
    method: 'POST', body: JSON.stringify({ invoice_id: 'inv-100' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.completed, true);
  assert.equal(body.alreadyCompleted, false);
  assert.deepEqual(stubGateway.verifyCalls.at(-1), 'inv-100');

  const after = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(after.status, 'active');
  assert.equal(after.isTrial, false);
  const gained = daysBetween(before.currentPeriodEnd, after.currentPeriodEnd);
  assert.ok(gained >= 27 && gained <= 32, `extension ${gained} days ≈ 1 month`);
  tenantA.periodEndAfterFirstPayment = after.currentPeriodEnd;

  const payments = (await (await request('/api/subscription/payments', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).payments;
  const paid = payments.find((p) => p.transactionId === checkout1.transactionId);
  assert.equal(paid.status, 'completed');
  assert.equal(paid.gatewayInvoiceId, 'inv-100');
  assert.equal(paid.gatewayMethod, 'bKash');
  assert.equal(paid.method, 'uddoktapay');
});

test('webhook: replaying the same IPN is an idempotent no-op', async () => {
  const res = await request('/api/subscription/webhook', {
    method: 'POST', body: JSON.stringify({ invoice_id: 'inv-100' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.completed, true);
  assert.equal(body.alreadyCompleted, true);
  const after = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(after.currentPeriodEnd, tenantA.periodEndAfterFirstPayment);
});

test('webhook: PENDING does not extend; ERROR marks the payment failed', async () => {
  const co = await (await request('/api/subscription/checkout', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ months: 6 }),
  })).json();
  assert.equal(co.amountPoisha, 269500);

  stubGateway.verifyResult = { status: 'PENDING', amount: '2695.00', invoiceId: 'inv-200', metadata: { transaction_id: co.transactionId } };
  const pending = await request('/api/subscription/webhook', { method: 'POST', body: JSON.stringify({ invoice_id: 'inv-200' }) });
  assert.equal((await pending.json()).completed, false);
  let payments = (await (await request('/api/subscription/payments', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).payments;
  assert.equal(payments.find((p) => p.transactionId === co.transactionId).status, 'pending');

  stubGateway.verifyResult = { status: 'ERROR', amount: '2695.00', invoiceId: 'inv-200', metadata: { transaction_id: co.transactionId } };
  const failed = await request('/api/subscription/webhook', { method: 'POST', body: JSON.stringify({ invoice_id: 'inv-200' }) });
  assert.equal((await failed.json()).completed, false);
  payments = (await (await request('/api/subscription/payments', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).payments;
  assert.equal(payments.find((p) => p.transactionId === co.transactionId).status, 'failed');
  const sub = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(sub.currentPeriodEnd, tenantA.periodEndAfterFirstPayment);
});

test('webhook: amount mismatch never extends and fails the payment', async () => {
  const co = await (await request('/api/subscription/checkout', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ months: 12 }),
  })).json();
  assert.equal(co.amountPoisha, 479000);
  stubGateway.verifyResult = { status: 'COMPLETED', amount: '1.00', invoiceId: 'inv-300', metadata: { transaction_id: co.transactionId } };
  const res = await request('/api/subscription/webhook', { method: 'POST', body: JSON.stringify({ invoice_id: 'inv-300' }) });
  const body = await res.json();
  assert.equal(body.completed, false);
  assert.equal(body.reason, 'AMOUNT_MISMATCH');
  const payments = (await (await request('/api/subscription/payments', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).payments;
  assert.equal(payments.find((p) => p.transactionId === co.transactionId).status, 'failed');
  const sub = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(sub.currentPeriodEnd, tenantA.periodEndAfterFirstPayment);
});

test('webhook: missing invoice_id 400; unknown transaction 404', async () => {
  const missing = await request('/api/subscription/webhook', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(missing.status, 400);
  stubGateway.verifyResult = { status: 'COMPLETED', amount: '499.00', invoiceId: 'inv-x', metadata: { transaction_id: 'sub_unknown' } };
  const unknown = await request('/api/subscription/webhook', { method: 'POST', body: JSON.stringify({ invoice_id: 'inv-x' }) });
  assert.equal(unknown.status, 404);
});

test('admin extend: dealer 403, super-admin extends and records a manual payment', async () => {
  const dealer = await request(`/api/admin/subscriptions/${tenantA.businessId}/extend`, {
    method: 'POST', cookie: ownerA.cookie, body: JSON.stringify({ months: 2 }),
  });
  assert.equal(dealer.status, 403);
  assert.equal((await request(`/api/admin/subscriptions/${tenantA.businessId}/extend`, {
    method: 'POST', body: JSON.stringify({ months: 2 }),
  })).status, 401);

  const before = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  const res = await request(`/api/admin/subscriptions/${tenantA.businessId}/extend`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({ months: 2, note: 'Paid via bKash personal' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.payment.method, 'manual');
  assert.equal(body.payment.status, 'completed');
  assert.equal(body.payment.amountPoisha, 99800);
  assert.equal(body.payment.note, 'Paid via bKash personal');
  const gained = daysBetween(before.currentPeriodEnd, body.subscription.currentPeriodEnd);
  assert.ok(gained >= 55 && gained <= 65, `manual extension ${gained} days ≈ 2 months`);
  assert.equal(body.subscription.status, 'active');
});

test('expiry: a lapsed period reads as expired with zero days left', async () => {
  const past = new Date(Date.now() - DAY);
  await Subscription.updateOne(
    { businessId: tenantB.businessId },
    { $set: { currentPeriodStart: new Date(Date.now() - 40 * DAY), currentPeriodEnd: past } },
  );
  const res = await request('/api/subscription', { cookie: tenantB.cookie, headers: tenantB.headers });
  assert.equal(res.status, 200);
  const { subscription } = await res.json();
  assert.equal(subscription.status, 'expired');
  assert.equal(subscription.isTrial, false);
  assert.equal(subscription.daysLeft, 0);
  // Lazy expiry is persisted.
  const row = await Subscription.findOne({ businessId: tenantB.businessId }).lean();
  assert.equal(row.status, 'expired');
});

test('checkout answers 503 PAYMENT_NOT_CONFIGURED when the gateway env is absent', async () => {
  const { srv, srvOrigin } = await buildServer({ uddoktapay: null });
  try {
    const res = await request('/api/subscription/checkout', {
      method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
      body: JSON.stringify({ months: 1 }), base: srvOrigin,
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'PAYMENT_NOT_CONFIGURED');
    const hook = await request('/api/subscription/webhook', {
      method: 'POST', body: JSON.stringify({ invoice_id: 'inv-any' }), base: srvOrigin,
    });
    assert.equal(hook.status, 503);
  } finally {
    const closed = new Promise((resolve) => srv.close(resolve));
    srv.closeAllConnections();
    await closed;
  }
});

test('uddoktapay client: documented wire shape for checkout + verify (stubbed fetch)', async () => {
  const calls = [];
  const fetchStub = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/api/checkout-v2')) {
      return { ok: true, json: async () => ({ status: true, message: 'Payment Url', payment_url: 'https://sandbox.uddoktapay.com/p/abc' }) };
    }
    return {
      ok: true,
      json: async () => ({
        status: 'COMPLETED', amount: '499.00', fee: '0.00', charged_amount: '499.00',
        invoice_id: 'inv-9', payment_method: 'Nagad', transaction_id: 'txn-9',
        metadata: { transaction_id: 'sub_ours' },
      }),
    };
  };
  const client = createUddoktaPayClient({ apiUrl: 'https://sandbox.uddoktapay.com/', apiKey: 'key-123', fetchImpl: fetchStub });
  assert.equal(client.isConfigured(), true);

  const charge = await client.createCharge({
    fullName: 'Dealer', email: 'd@example.test', amountPoisha: 49900,
    metadata: { transaction_id: 'sub_ours' },
    redirectUrl: 'https://app.example.test/ok', cancelUrl: 'https://app.example.test/no',
    webhookUrl: 'https://api.example.test/api/subscription/webhook',
  });
  assert.equal(charge.paymentUrl, 'https://sandbox.uddoktapay.com/p/abc');
  const createCall = calls[0];
  assert.equal(createCall.url, 'https://sandbox.uddoktapay.com/api/checkout-v2');
  assert.equal(createCall.options.headers['RT-UDDOKTAPAY-API-KEY'], 'key-123');
  const createBody = JSON.parse(createCall.options.body);
  assert.equal(createBody.amount, '499');
  assert.equal(createBody.full_name, 'Dealer');
  assert.equal(createBody.return_type, 'GET');
  assert.equal(createBody.webhook_url, 'https://api.example.test/api/subscription/webhook');

  const verified = await client.verifyPayment('inv-9');
  const verifyCall = calls[1];
  assert.equal(verifyCall.url, 'https://sandbox.uddoktapay.com/api/verify-payment');
  assert.deepEqual(JSON.parse(verifyCall.options.body), { invoice_id: 'inv-9' });
  assert.equal(verified.status, 'COMPLETED');
  assert.equal(verified.paymentMethod, 'Nagad');
  assert.equal(verified.metadata.transaction_id, 'sub_ours');

  const unconfigured = createUddoktaPayClient({});
  assert.equal(unconfigured.isConfigured(), false);
});

// ---- One free trial per user (Phase 2B Task 5, option A) ----

const createBusinessViaApi = async (cookie, label) => {
  const res = await request('/api/businesses', {
    method: 'POST', cookie, body: JSON.stringify({ name: unique(label) }),
  });
  assert.equal(res.status, 201);
  return res.json();
};

test('one trial per user: second business starts unpaid (expired), first trial untouched', async () => {
  const firstRowBefore = await Subscription.findOne({ businessId: tenantA.businessId }).lean();
  const { business, trialGranted } = await createBusinessViaApi(ownerA.cookie, 'Dealer A Second');
  assert.equal(trialGranted, false);
  const row = await Subscription.findOne({ businessId: business._id }).lean();
  assert.equal(row.status, 'expired');
  assert.equal(new Date(row.currentPeriodEnd).getTime(), new Date(row.currentPeriodStart).getTime());
  const res = await request('/api/subscription', {
    cookie: ownerA.cookie, headers: { 'x-business-id': String(business._id) },
  });
  assert.equal(res.status, 200);
  const { subscription } = await res.json();
  assert.equal(subscription.status, 'expired');
  assert.equal(subscription.isTrial, false);
  assert.equal(subscription.daysLeft, 0);
  // Existing business/trial unchanged (no retroactive change).
  const firstRowAfter = await Subscription.findOne({ businessId: tenantA.businessId }).lean();
  assert.equal(firstRowAfter.status, firstRowBefore.status);
  assert.equal(
    new Date(firstRowAfter.currentPeriodEnd).getTime(),
    new Date(firstRowBefore.currentPeriodEnd).getTime(),
  );
  // Claim stamp points at the first (trial) business.
  const owner = await User.findById(ownerA.user._id).lean();
  assert.ok(owner.freeTrialClaimedAt);
  assert.equal(String(owner.freeTrialBusinessId), tenantA.businessId);
});

test('one trial per user: pre-policy owner (model-created business) gets no new trial', async () => {
  const { business, trialGranted } = await createBusinessViaApi(tenantB.cookie, 'Dealer B Second');
  assert.equal(trialGranted, false);
  const row = await Subscription.findOne({ businessId: business._id }).lean();
  assert.equal(row.status, 'expired');
});

test('one trial per user: staff member first own business gets trial, second does not', async () => {
  const first = await createBusinessViaApi(staffCookieA, 'Staff Own Shop');
  assert.equal(first.trialGranted, true);
  const firstRow = await Subscription.findOne({ businessId: first.business._id }).lean();
  assert.equal(firstRow.status, 'trial');
  const second = await createBusinessViaApi(staffCookieA, 'Staff Second Shop');
  assert.equal(second.trialGranted, false);
  const secondRow = await Subscription.findOne({ businessId: second.business._id }).lean();
  assert.equal(secondRow.status, 'expired');
});

test('one trial per user: concurrent creates grant exactly one trial', async () => {
  const fresh = await createAuthUser('trial-race');
  const [a, b] = await Promise.all([
    createBusinessViaApi(fresh.cookie, 'Race Shop One'),
    createBusinessViaApi(fresh.cookie, 'Race Shop Two'),
  ]);
  assert.deepEqual([a.trialGranted, b.trialGranted].sort(), [false, true]);
  const rows = await Subscription.find({
    businessId: { $in: [a.business._id, b.business._id] },
  }).lean();
  assert.deepEqual(rows.map((r) => r.status).sort(), ['expired', 'trial']);
  const user = await User.findById(fresh.user._id).lean();
  assert.ok(user.freeTrialClaimedAt);
  assert.ok([String(a.business._id), String(b.business._id)].includes(String(user.freeTrialBusinessId)));
});
