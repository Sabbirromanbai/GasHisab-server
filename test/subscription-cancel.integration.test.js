import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { createSale } from '../src/modules/sale.service.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * HTTP-level test for the cancellation batch:
 *  - Dealer cancellation is a REQUEST flow: POST /api/subscription/
 *    cancel-request only records a pending request (status/access
 *    untouched); withdraw clears it. There is NO dealer route that
 *    cancels directly.
 *  - Admin decides: approve performs the immediate cancel (status
 *    'cancelled', period end = now, request marked 'approved');
 *    dismiss clears the request and cancels nothing. Both 409 when
 *    no request is pending.
 *  - Direct admin cancel (POST /api/admin/dealers/:id/subscription/
 *    cancel) is immediate, keeps history, and a manual extend revives.
 *  - Claim payerName is required (400 without) and visible to admin.
 *  - Dealer soft delete kills tenant access (403 BUSINESS_DELETED),
 *    restore revives it; permanent erase only works on a soft-deleted
 *    business and removes every trace, including sole-business users.
 *  - F2: a zero-total sale is born 'paid' with due 0.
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
let Product;
let Stock;

const stubGateway = {
  isConfigured: () => true,
  createCharge: async () => ({ paymentUrl: 'https://pay.example.test/checkout/x' }),
  verifyPayment: async () => ({ status: 'PENDING' }),
};

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  [User, Business, BusinessMember, Subscription, SubscriptionPayment, Product, Stock] = await Promise.all([
    import('../src/modules/user.model.js').then((m) => m.default),
    import('../src/modules/business.model.js').then((m) => m.default),
    import('../src/modules/business-member.model.js').then((m) => m.default),
    import('../src/modules/subscription.model.js').then((m) => m.default),
    import('../src/modules/subscription-payment.model.js').then((m) => m.default),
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
    secret: 'cancel-test-secret-cancel-test-secret',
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

let ownerA;
let tenantA;
let tenantB;
let ownerB;
let staffCookieA;
let adminUser;
let adminTenant; // the super-admin's OWN business (delete guard target)

test('setup: businesses A (API) and B (models), staff, super-admin with own business', async () => {
  ownerA = await createAuthUser('cx-owner-a');
  const created = await request('/api/businesses', {
    method: 'POST', cookie: ownerA.cookie,
    body: JSON.stringify({ name: unique('Dealer A') }),
  });
  assert.equal(created.status, 201);
  const business = (await created.json()).business;
  tenantA = { businessId: String(business._id), headers: { 'x-business-id': String(business._id) } };

  ownerB = await createAuthUser('cx-owner-b');
  const businessB = await Business.create({ name: unique('Dealer B'), slug: unique('dealer-b').toLowerCase(), status: 'active' });
  await BusinessMember.create({ businessId: businessB._id, userId: ownerB.user._id, role: 'owner', status: 'active' });
  tenantB = { businessId: String(businessB._id), headers: { 'x-business-id': String(businessB._id) } };

  const staff = await createAuthUser('cx-staff-a');
  await BusinessMember.create({ businessId: tenantA.businessId, userId: staff.user._id, role: 'staff', status: 'active' });
  staffCookieA = staff.cookie;

  adminUser = await createAuthUser('cx-admin');
  await User.updateOne({ _id: adminUser.user._id }, { $set: { platformRole: 'super_admin' } });
  const adminBusiness = await Business.create({ name: unique('Platform HQ'), slug: unique('platform-hq').toLowerCase(), status: 'active' });
  await BusinessMember.create({ businessId: adminBusiness._id, userId: adminUser.user._id, role: 'owner', status: 'active' });
  adminTenant = { businessId: String(adminBusiness._id), headers: { 'x-business-id': String(adminBusiness._id) } };
});

// ---------- dealer cancel-request flow ----------

test('cancel-request: records a pending request; status and access are untouched', async () => {
  const res = await request('/api/subscription/cancel-request', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ reason: '  Closing the shop  ' }),
  });
  assert.equal(res.status, 200);
  const { subscription } = await res.json();
  // The request is recorded (reason trimmed) — and NOTHING else moved.
  assert.equal(subscription.cancelRequest.status, 'pending');
  assert.equal(subscription.cancelRequest.reason, 'Closing the shop');
  assert.ok(subscription.cancelRequest.requestedAt);
  assert.equal(subscription.status, 'trial');
  assert.ok(subscription.daysLeft > 0);

  const after = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(after.status, 'trial');
  assert.equal(after.cancelRequest.status, 'pending');
  assert.equal(after.currentPeriodEnd, subscription.currentPeriodEnd);

  // Re-requesting while pending refreshes reason + time (idempotent).
  const again = await request('/api/subscription/cancel-request', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ reason: 'Changed my mind about the reason' }),
  });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).subscription.cancelRequest.reason, 'Changed my mind about the reason');
});

test('cancel-request: staff cannot request (403); other tenant cannot see or act', async () => {
  const staff = await request('/api/subscription/cancel-request', {
    method: 'POST', cookie: staffCookieA, headers: tenantA.headers, body: JSON.stringify({}),
  });
  assert.equal(staff.status, 403);

  // Tenant B aiming at A's business context is denied at the tenant gate.
  const cross = await request('/api/subscription/cancel-request', {
    method: 'POST', cookie: ownerB.cookie, headers: tenantA.headers, body: JSON.stringify({}),
  });
  assert.equal(cross.status, 403);
  const crossWithdraw = await request('/api/subscription/cancel-request/withdraw', {
    method: 'POST', cookie: ownerB.cookie, headers: tenantA.headers, body: JSON.stringify({}),
  });
  assert.equal(crossWithdraw.status, 403);

  // A's request is still pending, untouched by B's attempts.
  const mine = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(mine.cancelRequest.status, 'pending');
});

test('admin detail shows the pending request; dismiss clears it and cancels nothing', async () => {
  const detail = await (await request(`/api/admin/businesses/${tenantA.businessId}`, { cookie: adminUser.cookie })).json();
  assert.equal(detail.subscription.cancelRequest.status, 'pending');
  assert.equal(detail.subscription.cancelRequest.reason, 'Changed my mind about the reason');

  const res = await request(`/api/admin/dealers/${tenantA.businessId}/subscription/cancel-request/dismiss`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const { subscription } = await res.json();
  assert.equal(subscription.cancelRequest.status, 'none');
  assert.equal(subscription.cancelRequest.reason, null);
  assert.equal(subscription.status, 'trial');

  // The dealer sees the request gone; the plan runs on.
  const mine = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(mine.cancelRequest.status, 'none');
  assert.equal(mine.status, 'trial');

  // Dismissing again (nothing pending) is a 409.
  const again = await request(`/api/admin/dealers/${tenantA.businessId}/subscription/cancel-request/dismiss`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'NO_PENDING_CANCEL_REQUEST');
});

test('withdraw: dealer clears their own pending request; no-op when none pending', async () => {
  await request('/api/subscription/cancel-request', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ reason: 'Too expensive' }),
  });
  const res = await request('/api/subscription/cancel-request/withdraw', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers, body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const { subscription } = await res.json();
  assert.equal(subscription.cancelRequest.status, 'none');
  assert.equal(subscription.status, 'trial');

  const again = await request('/api/subscription/cancel-request/withdraw', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers, body: JSON.stringify({}),
  });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).subscription.cancelRequest.status, 'none');
});

test('approve: admin approval cancels immediately and marks the request approved', async () => {
  await request('/api/subscription/cancel-request', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ reason: 'Moving abroad' }),
  });

  // A dealer (non-admin) cannot approve; anonymous cannot either.
  const dealerTry = await request(`/api/admin/dealers/${tenantA.businessId}/subscription/cancel-request/approve`, {
    method: 'POST', cookie: ownerA.cookie, body: JSON.stringify({}),
  });
  assert.equal(dealerTry.status, 403);
  assert.equal((await request(`/api/admin/dealers/${tenantA.businessId}/subscription/cancel-request/approve`, {
    method: 'POST', body: JSON.stringify({}),
  })).status, 401);

  const before = Date.now();
  const res = await request(`/api/admin/dealers/${tenantA.businessId}/subscription/cancel-request/approve`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const { subscription } = await res.json();
  assert.equal(subscription.status, 'cancelled');
  assert.equal(subscription.daysLeft, 0);
  assert.ok(Math.abs(new Date(subscription.currentPeriodEnd).getTime() - before) < 60_000);
  assert.ok(subscription.cancelledAt);
  assert.equal(subscription.cancelRequest.status, 'approved');
  assert.equal(subscription.cancelRequest.reason, 'Moving abroad');

  const mine = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(mine.status, 'cancelled');

  // Approving again: no longer pending -> 409.
  const again = await request(`/api/admin/dealers/${tenantA.businessId}/subscription/cancel-request/approve`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'NO_PENDING_CANCEL_REQUEST');

  // A cancelled dealer cannot file a new request.
  const reRequest = await request('/api/subscription/cancel-request', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers, body: JSON.stringify({}),
  });
  assert.equal(reRequest.status, 409);
  assert.equal((await reRequest.json()).code, 'SUBSCRIPTION_ALREADY_ENDED');
});

// ---------- direct admin cancel + extend revival ----------

test('admin cancel: immediate, history kept, manual extend revives the dealer', async () => {
  // Give tenant B a completed manual payment first (history to keep).
  const extend = await request(`/api/admin/subscriptions/${tenantB.businessId}/extend`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({ months: 1, note: 'Cash at office' }),
  });
  assert.equal(extend.status, 200);
  assert.equal((await extend.json()).subscription.status, 'active');

  const dealerTry = await request(`/api/admin/dealers/${tenantB.businessId}/subscription/cancel`, {
    method: 'POST', cookie: ownerB.cookie, body: JSON.stringify({}),
  });
  assert.equal(dealerTry.status, 403);

  const res = await request(`/api/admin/dealers/${tenantB.businessId}/subscription/cancel`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const { subscription } = await res.json();
  assert.equal(subscription.status, 'cancelled');
  assert.equal(subscription.daysLeft, 0);
  assert.ok(subscription.cancelledAt);
  const firstCancelledAt = subscription.cancelledAt;

  // History is NOT deleted: payment rows and the subscription row stay.
  const detail = await (await request(`/api/admin/businesses/${tenantB.businessId}`, { cookie: adminUser.cookie })).json();
  assert.equal(detail.subscription.status, 'cancelled');
  assert.equal(detail.payments.length, 1);
  assert.equal(detail.payments[0].method, 'manual');
  assert.equal(detail.payments[0].status, 'completed');
  assert.ok(await Subscription.findOne({ businessId: tenantB.businessId }).lean());

  // Cancelling again is a no-op that keeps the original stamp.
  const again = await request(`/api/admin/dealers/${tenantB.businessId}/subscription/cancel`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).subscription.cancelledAt, firstCancelledAt);

  // Manual extend on the cancelled subscription revives it.
  const revive = await request(`/api/admin/subscriptions/${tenantB.businessId}/extend`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({ months: 1 }),
  });
  assert.equal(revive.status, 200);
  const revived = (await revive.json()).subscription;
  assert.equal(revived.status, 'active');
  assert.ok(new Date(revived.currentPeriodEnd).getTime() > Date.now());
  assert.equal(revived.cancelledAt, null);

  const mine = (await (await request('/api/subscription', { cookie: ownerB.cookie, headers: tenantB.headers })).json()).subscription;
  assert.equal(mine.status, 'active');
});

// ---------- claim payerName ----------

test('claims: payerName is required (400), stored, and visible in the admin inbox', async () => {
  const missing = await request('/api/subscription/claims', {
    method: 'POST', cookie: ownerB.cookie, headers: tenantB.headers,
    body: JSON.stringify({ months: 1, method: 'bkash', trxId: 'PN11122233', senderNumber: '01712345678' }),
  });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, 'PAYER_NAME_REQUIRED');

  const blank = await request('/api/subscription/claims', {
    method: 'POST', cookie: ownerB.cookie, headers: tenantB.headers,
    body: JSON.stringify({ months: 1, method: 'bkash', payerName: '   ', trxId: 'PN11122233', senderNumber: '01712345678' }),
  });
  assert.equal(blank.status, 400);
  assert.equal((await blank.json()).code, 'PAYER_NAME_REQUIRED');

  const created = await request('/api/subscription/claims', {
    method: 'POST', cookie: ownerB.cookie, headers: tenantB.headers,
    body: JSON.stringify({ months: 1, method: 'bkash', payerName: '  Jamal Hossain  ', trxId: 'PN11122233', senderNumber: '01712345678' }),
  });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).payment.payerName, 'Jamal Hossain');

  const inbox = await (await request('/api/admin/claims?status=pending', { cookie: adminUser.cookie })).json();
  const claim = inbox.claims.find((c) => c.trxId === 'PN11122233');
  assert.ok(claim, 'claim is in the admin inbox');
  assert.equal(claim.payerName, 'Jamal Hossain');

  // Duplicate TrxID behaviour is unchanged.
  const duplicate = await request('/api/subscription/claims', {
    method: 'POST', cookie: ownerB.cookie, headers: tenantB.headers,
    body: JSON.stringify({ months: 1, method: 'nagad', payerName: 'Jamal Hossain', trxId: 'PN11122233', senderNumber: '01712345678' }),
  });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, 'CLAIM_DUPLICATE');
});

// ---------- dealer soft delete / restore / permanent erase ----------

let throwaway;
test('soft delete: tenant access dies with BUSINESS_DELETED, list hides the dealer, data stays', async () => {
  // A throwaway dealer with data in several modules.
  const owner = await createAuthUser('cx-throwaway');
  const business = await Business.create({ name: unique('Throwaway'), slug: unique('throwaway').toLowerCase(), status: 'active' });
  await BusinessMember.create({ businessId: business._id, userId: owner.user._id, role: 'owner', status: 'active' });
  const product = await Product.create({
    businessId: business._id, brand: 'brand-x', cylinderSizeKg: 12,
    purchasePrice: 100000, sellingPrice: 150000, status: 'active', kind: 'lpg_cylinder',
  });
  await Stock.create({ businessId: business._id, productId: product._id, warehouseId: null, fullQty: 0, emptyQty: 0, damagedQty: 0, rejectedQty: 0, newQty: 3 });
  await Subscription.create({
    businessId: business._id, status: 'trial',
    trialEndsAt: new Date(Date.now() + 30 * DAY),
    currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * DAY),
  });
  throwaway = {
    businessId: String(business._id),
    headers: { 'x-business-id': String(business._id) },
    ownerCookie: owner.cookie,
    ownerId: String(owner.user._id),
    productId: String(product._id),
  };

  // Access works before the delete.
  assert.equal((await request('/api/subscription', { cookie: owner.cookie, headers: throwaway.headers })).status, 200);

  // A dealer cannot delete; the admin can.
  const dealerTry = await request(`/api/admin/dealers/${throwaway.businessId}/delete`, {
    method: 'POST', cookie: owner.cookie, body: JSON.stringify({}),
  });
  assert.equal(dealerTry.status, 403);
  const res = await request(`/api/admin/dealers/${throwaway.businessId}/delete`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.business.status, 'deleted');
  assert.ok(body.business.deletedAt);

  // Tenant access is dead — with the distinct BUSINESS_DELETED code.
  const tenantHit = await request('/api/subscription', { cookie: owner.cookie, headers: throwaway.headers });
  assert.equal(tenantHit.status, 403);
  assert.equal((await tenantHit.json()).code, 'BUSINESS_DELETED');

  // Gone from the default dealer list; present in the Deleted list.
  const list = await (await request('/api/admin/businesses', { cookie: adminUser.cookie })).json();
  assert.ok(!list.businesses.some((b) => b.businessId === throwaway.businessId));
  const deletedList = await (await request('/api/admin/businesses?deleted=only', { cookie: adminUser.cookie })).json();
  const deletedRow = deletedList.businesses.find((b) => b.businessId === throwaway.businessId);
  assert.ok(deletedRow, 'deleted dealer is listed under deleted=only');
  assert.equal(deletedRow.businessStatus, 'deleted');
  assert.ok(deletedRow.deletedAt);

  // NO data was removed.
  assert.ok(await Business.findById(throwaway.businessId).lean());
  assert.ok(await Product.findById(throwaway.productId).lean());
  assert.ok(await Subscription.findOne({ businessId: throwaway.businessId }).lean());
});

test('restore: a soft-deleted dealer gets access back', async () => {
  const res = await request(`/api/admin/dealers/${throwaway.businessId}/restore`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).business.status, 'active');

  assert.equal((await request('/api/subscription', { cookie: throwaway.ownerCookie, headers: throwaway.headers })).status, 200);
  const list = await (await request('/api/admin/businesses', { cookie: adminUser.cookie })).json();
  assert.ok(list.businesses.some((b) => b.businessId === throwaway.businessId));
});

test('permanent erase: 409 before soft delete; after it, zero trace remains', async () => {
  // Not soft-deleted yet -> 409.
  const early = await request(`/api/admin/dealers/${throwaway.businessId}/permanent`, {
    method: 'DELETE', cookie: adminUser.cookie,
  });
  assert.equal(early.status, 409);
  assert.equal((await early.json()).code, 'BUSINESS_NOT_DELETED');

  // Soft-delete, then erase for real.
  await request(`/api/admin/dealers/${throwaway.businessId}/delete`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  const res = await request(`/api/admin/dealers/${throwaway.businessId}/permanent`, {
    method: 'DELETE', cookie: adminUser.cookie,
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.deleted, true);
  assert.equal(body.removedUsers, 1);

  // Zero documents carry the businessId anywhere; the business is gone;
  // the sole-owner user account is gone too.
  const db = mongoose.connection.db;
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  for (const { name } of collections) {
    if (name.startsWith('system.')) continue;
    const count = await db.collection(name).countDocuments({ businessId: new mongoose.Types.ObjectId(throwaway.businessId) });
    assert.equal(count, 0, `collection ${name} still holds documents for the erased business`);
  }
  assert.equal(await Business.findById(throwaway.businessId).lean(), null);
  assert.equal(await User.findById(throwaway.ownerId).lean(), null);
});

test('permanent erase: a user with another business keeps their account', async () => {
  // ownerB belongs to tenant B AND to a second throwaway business.
  const business = await Business.create({ name: unique('Second'), slug: unique('second').toLowerCase(), status: 'active' });
  await BusinessMember.create({ businessId: business._id, userId: ownerB.user._id, role: 'owner', status: 'active' });
  const id = String(business._id);
  await request(`/api/admin/dealers/${id}/delete`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  const res = await request(`/api/admin/dealers/${id}/permanent`, {
    method: 'DELETE', cookie: adminUser.cookie,
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).removedUsers, 0);
  assert.ok(await User.findById(ownerB.user._id).lean(), 'shared user survives');
  assert.ok(await BusinessMember.findOne({ businessId: tenantB.businessId, userId: ownerB.user._id }).lean());
});

test("delete guard: the super-admin's own business cannot be deleted", async () => {
  const soft = await request(`/api/admin/dealers/${adminTenant.businessId}/delete`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(soft.status, 409);
  assert.equal((await soft.json()).code, 'CANNOT_DELETE_OWN_BUSINESS');

  const permanent = await request(`/api/admin/dealers/${adminTenant.businessId}/permanent`, {
    method: 'DELETE', cookie: adminUser.cookie,
  });
  assert.equal(permanent.status, 409);
  assert.equal((await permanent.json()).code, 'CANNOT_DELETE_OWN_BUSINESS');

  const row = await Business.findById(adminTenant.businessId).lean();
  assert.equal(row.status, 'active');
});

// ---------- F2: zero-total sale ----------

test('zero-total sale: stored as paid with due 0, not unpaid', async () => {
  const business = await Business.create({ name: unique('ZeroSale'), slug: unique('zero-sale').toLowerCase(), status: 'active' });
  const owner = await User.create({ name: 'Zero Owner', email: `${unique('zero')}@example.test`, status: 'active' });
  await BusinessMember.create({ businessId: business._id, userId: owner._id, role: 'owner', status: 'active' });
  const product = await Product.create({
    businessId: business._id, brand: 'brand-z', cylinderSizeKg: 12,
    purchasePrice: 100000, sellingPrice: 150000, status: 'active', kind: 'lpg_cylinder',
  });
  await Stock.create({ businessId: business._id, productId: product._id, warehouseId: null, fullQty: 0, emptyQty: 0, damagedQty: 0, rejectedQty: 0, newQty: 2 });

  const sale = await createSale({
    businessId: business._id, actorId: owner._id, invoiceNumber: unique('INV-ZERO'),
    items: [{ productId: String(product._id), quantity: 1, unitSellingPricePoisha: 0 }],
    idempotencyKey: unique('zero-sale'),
  });
  assert.equal(sale.total, 0);
  assert.equal(sale.dueAmount, 0);
  assert.equal(sale.status, 'paid');
});
