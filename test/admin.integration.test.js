import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { addMonthsDhaka } from '../src/modules/subscription.service.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * HTTP-level Platform Admin test: overview counts, business list/search/
 * status filter, business detail, and the manual-payment claim flow
 * (dealer submits a bKash/Nagad/Rocket TrxID -> super-admin approves and
 * the subscription extends through the shared completion path, or
 * rejects and nothing extends). Non-admin callers get 403 on every
 * /api/admin/* route; anonymous callers get 401.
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
    secret: 'admin-test-secret-admin-test-secret',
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

let adminUser;
let ownerA;
let ownerB;
let staffA;
let tenantA;
let tenantB;

test('setup: super-admin, two dealer businesses via API (with contact phones), one staff member', async () => {
  adminUser = await createAuthUser('adm-admin');
  await User.updateOne({ _id: adminUser.user._id }, { $set: { platformRole: 'super_admin' } });

  ownerA = await createAuthUser('adm-owner-a');
  const createdA = await request('/api/businesses', {
    method: 'POST', cookie: ownerA.cookie,
    body: JSON.stringify({ name: unique('Alpha LPG'), contact: { phone: '01711111111', email: ownerA.email } }),
  });
  assert.equal(createdA.status, 201);
  const businessA = (await createdA.json()).business;
  tenantA = { businessId: String(businessA._id), name: businessA.name, headers: { 'x-business-id': String(businessA._id) } };

  ownerB = await createAuthUser('adm-owner-b');
  const createdB = await request('/api/businesses', {
    method: 'POST', cookie: ownerB.cookie,
    body: JSON.stringify({ name: unique('Beta Gas'), contact: { phone: '01822222222', email: ownerB.email } }),
  });
  assert.equal(createdB.status, 201);
  const businessB = (await createdB.json()).business;
  tenantB = { businessId: String(businessB._id), name: businessB.name, headers: { 'x-business-id': String(businessB._id) } };

  staffA = await createAuthUser('adm-staff-a');
  await BusinessMember.create({ businessId: tenantA.businessId, userId: staffA.user._id, role: 'staff' });
});

test('admin guards: anonymous 401 and dealer/staff 403 on every admin route', async () => {
  const routes = [
    ['GET', '/api/admin/overview'],
    ['GET', '/api/admin/businesses'],
    ['GET', `/api/admin/businesses/${tenantA.businessId}`],
    ['GET', '/api/admin/claims'],
    ['GET', '/api/admin/claims?status=pending'],
    ['POST', '/api/admin/claims/64b64c2f4f4f4f4f4f4f4f4f/approve'],
    ['POST', '/api/admin/claims/64b64c2f4f4f4f4f4f4f4f4f/reject'],
    ['POST', `/api/admin/subscriptions/${tenantA.businessId}/extend`],
  ];
  for (const [method, path] of routes) {
    const anon = await request(path, { method, body: method === 'POST' ? JSON.stringify({}) : undefined });
    assert.equal(anon.status, 401, `anon ${method} ${path}`);
    const dealer = await request(path, {
      method, cookie: ownerA.cookie, body: method === 'POST' ? JSON.stringify({}) : undefined,
    });
    assert.equal(dealer.status, 403, `dealer ${method} ${path}`);
    assert.equal((await dealer.json()).code, 'PLATFORM_ADMIN_REQUIRED');
    const staff = await request(path, {
      method, cookie: staffA.cookie, body: method === 'POST' ? JSON.stringify({}) : undefined,
    });
    assert.equal(staff.status, 403, `staff ${method} ${path}`);
  }
});

test('overview: counts for two fresh trial businesses', async () => {
  const res = await request('/api/admin/overview', { cookie: adminUser.cookie });
  assert.equal(res.status, 200);
  const { stats, recentBusinesses } = await res.json();
  assert.equal(stats.totalBusinesses, 2);
  assert.equal(stats.totalUsers, 4);
  assert.equal(stats.trialsActive, 2);
  assert.equal(stats.paidActive, 0);
  assert.equal(stats.expired, 0);
  assert.equal(stats.paymentsThisMonthPoisha, 0);
  assert.equal(stats.signupsLast30Days, 4);
  assert.equal(recentBusinesses.length, 2);
  // Newest first: Beta was created after Alpha.
  assert.equal(recentBusinesses[0].businessId, tenantB.businessId);
  assert.equal(recentBusinesses[0].name, tenantB.name);
  assert.equal(recentBusinesses[0].ownerEmail, ownerB.email);
  assert.equal(recentBusinesses[0].subscriptionStatus, 'trial');
  assert.ok(recentBusinesses[0].currentPeriodEnd);
  assert.equal(recentBusinesses[1].businessId, tenantA.businessId);
});

test('businesses list: owner context, search by name/email/phone, status filter', async () => {
  const all = await (await request('/api/admin/businesses', { cookie: adminUser.cookie })).json();
  assert.equal(all.businesses.length, 2);
  const a = all.businesses.find((b) => b.businessId === tenantA.businessId);
  assert.equal(a.name, tenantA.name);
  assert.equal(a.ownerEmail, ownerA.email);
  assert.ok(a.ownerName);
  assert.equal(a.ownerPhone, '01711111111');
  assert.equal(a.subscription.status, 'trial');
  assert.equal(a.subscription.isTrial, true);
  assert.ok(a.subscription.daysLeft >= 27 && a.subscription.daysLeft <= 31);
  assert.ok(a.createdAt);

  const byName = await (await request(`/api/admin/businesses?q=${encodeURIComponent('alpha lpg')}`, { cookie: adminUser.cookie })).json();
  assert.deepEqual(byName.businesses.map((b) => b.businessId), [tenantA.businessId]);

  const byEmail = await (await request(`/api/admin/businesses?q=${encodeURIComponent(ownerB.email.split('@')[0])}`, { cookie: adminUser.cookie })).json();
  assert.deepEqual(byEmail.businesses.map((b) => b.businessId), [tenantB.businessId]);

  const byPhone = await (await request('/api/admin/businesses?q=01822222222', { cookie: adminUser.cookie })).json();
  assert.deepEqual(byPhone.businesses.map((b) => b.businessId), [tenantB.businessId]);

  const trials = await (await request('/api/admin/businesses?status=trial', { cookie: adminUser.cookie })).json();
  assert.equal(trials.businesses.length, 2);
  const actives = await (await request('/api/admin/businesses?status=active', { cookie: adminUser.cookie })).json();
  assert.equal(actives.businesses.length, 0);
  const badStatus = await request('/api/admin/businesses?status=bogus', { cookie: adminUser.cookie });
  assert.equal(badStatus.status, 400);
});

test('business detail: profile, owner, subscription and empty payments; unknown id 404', async () => {
  const res = await request(`/api/admin/businesses/${tenantA.businessId}`, { cookie: adminUser.cookie });
  assert.equal(res.status, 200);
  const detail = await res.json();
  assert.equal(detail.business.businessId, tenantA.businessId);
  assert.equal(detail.business.name, tenantA.name);
  assert.equal(detail.business.contact.phone, '01711111111');
  assert.equal(detail.owner.email, ownerA.email);
  assert.equal(detail.owner.phone, '01711111111');
  assert.equal(detail.subscription.status, 'trial');
  assert.deepEqual(detail.payments, []);

  const missing = await request('/api/admin/businesses/64b64c2f4f4f4f4f4f4f4f4f', { cookie: adminUser.cookie });
  assert.equal(missing.status, 404);
  const invalid = await request('/api/admin/businesses/not-an-id', { cookie: adminUser.cookie });
  assert.equal(invalid.status, 400);
});

let claimA;
test('claim create: server-priced, normalized TrxID, pending claim; validation errors typed', async () => {
  const res = await request('/api/subscription/claims', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ months: 6, method: 'bkash', payerName: 'Karim Uddin', trxId: 'ab12cd34ef', senderNumber: '01712345678' }),
  });
  assert.equal(res.status, 201);
  claimA = (await res.json()).payment;
  assert.equal(claimA.amountPoisha, 269500);
  assert.equal(claimA.months, 6);
  assert.equal(claimA.method, 'bkash');
  assert.equal(claimA.status, 'pending');
  assert.equal(claimA.claimStatus, 'pending');
  assert.equal(claimA.payerName, 'Karim Uddin');
  assert.equal(claimA.trxId, 'AB12CD34EF');
  assert.equal(claimA.senderNumber, '01712345678');

  const row = await SubscriptionPayment.findOne({ trxId: 'AB12CD34EF' }).lean();
  assert.ok(row);
  claimA.paymentId = String(row._id);

  const badBodies = [
    [{ months: 6, method: 'bkash', trxId: 'AB1', senderNumber: '01712345678' }, 'INVALID_TRX_ID'],
    [{ months: 6, method: 'bkash', trxId: 'AB12CD34E!', senderNumber: '01712345678' }, 'INVALID_TRX_ID'],
    [{ months: 6, method: 'bkash', trxId: 'ZZ99YY88XX', senderNumber: '1712345678' }, 'INVALID_SENDER_NUMBER'],
    [{ months: 6, method: 'bkash', trxId: 'ZZ99YY88XX', senderNumber: '02712345678' }, 'INVALID_SENDER_NUMBER'],
    [{ months: 6, method: 'card', trxId: 'ZZ99YY88XX', senderNumber: '01712345678' }, 'INVALID_CLAIM_METHOD'],
    [{ months: 3, method: 'bkash', trxId: 'ZZ99YY88XX', senderNumber: '01712345678' }, 'INVALID_SUBSCRIPTION_MONTHS'],
  ];
  for (const [body, code] of badBodies) {
    const bad = await request('/api/subscription/claims', {
      method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers, body: JSON.stringify(body),
    });
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.equal((await bad.json()).code, code);
  }

  // Staff cannot submit claims (owner/admin write).
  const staff = await request('/api/subscription/claims', {
    method: 'POST', cookie: staffA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ months: 1, method: 'nagad', payerName: 'Staff Person', trxId: 'STAFF12345', senderNumber: '01712345678' }),
  });
  assert.equal(staff.status, 403);

  // The claim is visible in the tenant's own payment history.
  const payments = (await (await request('/api/subscription/payments', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).payments;
  const mine = payments.find((p) => p.transactionId === claimA.transactionId);
  assert.equal(mine.claimStatus, 'pending');
  assert.equal(mine.trxId, 'AB12CD34EF');
});

test('claim create: duplicate TrxID is a 409 — same business and across businesses', async () => {
  const same = await request('/api/subscription/claims', {
    method: 'POST', cookie: ownerA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ months: 1, method: 'bkash', payerName: 'Karim Uddin', trxId: 'AB12CD34EF', senderNumber: '01712345678' }),
  });
  assert.equal(same.status, 409);
  assert.equal((await same.json()).code, 'CLAIM_DUPLICATE');

  const cross = await request('/api/subscription/claims', {
    method: 'POST', cookie: ownerB.cookie, headers: tenantB.headers,
    body: JSON.stringify({ months: 1, method: 'nagad', payerName: 'Other Person', trxId: 'ab12cd34ef', senderNumber: '01899999999' }),
  });
  assert.equal(cross.status, 409);
  assert.equal((await cross.json()).code, 'CLAIM_DUPLICATE');
});

test('admin claims inbox: pending claim carries business + owner context', async () => {
  const res = await request('/api/admin/claims?status=pending', { cookie: adminUser.cookie });
  assert.equal(res.status, 200);
  const { claims } = await res.json();
  assert.equal(claims.length, 1);
  const claim = claims[0];
  assert.equal(claim.paymentId, claimA.paymentId);
  assert.equal(claim.businessId, tenantA.businessId);
  assert.equal(claim.businessName, tenantA.name);
  assert.equal(claim.ownerEmail, ownerA.email);
  assert.equal(claim.ownerPhone, '01711111111');
  assert.equal(claim.amountPoisha, 269500);
  assert.equal(claim.months, 6);
  assert.equal(claim.method, 'bkash');
  assert.equal(claim.payerName, 'Karim Uddin');
  assert.equal(claim.trxId, 'AB12CD34EF');
  assert.equal(claim.senderNumber, '01712345678');
  assert.equal(claim.claimStatus, 'pending');

  const approved = await (await request('/api/admin/claims?status=approved', { cookie: adminUser.cookie })).json();
  assert.equal(approved.claims.length, 0);
  const badStatus = await request('/api/admin/claims?status=bogus', { cookie: adminUser.cookie });
  assert.equal(badStatus.status, 400);
});

test('approve: completes the payment and extends exactly by the claimed months, stacking on the trial end', async () => {
  const before = (await (await request('/api/subscription', { cookie: ownerA.cookie, headers: tenantA.headers })).json()).subscription;
  assert.equal(before.status, 'trial');

  const res = await request(`/api/admin/claims/${claimA.paymentId}/approve`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.payment.status, 'completed');
  assert.equal(body.payment.claimStatus, 'approved');
  assert.ok(body.payment.reviewedAt);
  assert.ok(body.payment.completedAt);
  assert.equal(body.subscription.status, 'active');
  // Stacks from the still-running trial end, by whole calendar months.
  assert.equal(body.subscription.currentPeriodEnd, addMonthsDhaka(new Date(before.currentPeriodEnd), 6).toISOString());

  const row = await SubscriptionPayment.findById(claimA.paymentId).lean();
  assert.equal(row.status, 'completed');
  assert.equal(row.claimStatus, 'approved');
  assert.ok(row.reviewedBy);

  // Approving again (or rejecting afterwards) is a typed 409.
  const again = await request(`/api/admin/claims/${claimA.paymentId}/approve`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'CLAIM_NOT_PENDING');
  const rejectAfter = await request(`/api/admin/claims/${claimA.paymentId}/reject`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(rejectAfter.status, 409);

  // Unknown payment id -> 404.
  const missing = await request('/api/admin/claims/64b64c2f4f4f4f4f4f4f4f4f/approve', {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(missing.status, 404);
});

let claimB;
test('reject: payment fails with the review note and the subscription does NOT extend', async () => {
  const created = await request('/api/subscription/claims', {
    method: 'POST', cookie: ownerB.cookie, headers: tenantB.headers,
    body: JSON.stringify({ months: 1, method: 'rocket', payerName: 'Rahim Sheikh', trxId: 'RK77889900', senderNumber: '01955554444' }),
  });
  assert.equal(created.status, 201);
  claimB = (await created.json()).payment;
  const rowB = await SubscriptionPayment.findOne({ trxId: 'RK77889900' }).lean();
  claimB.paymentId = String(rowB._id);

  const before = (await (await request('/api/subscription', { cookie: ownerB.cookie, headers: tenantB.headers })).json()).subscription;

  const res = await request(`/api/admin/claims/${claimB.paymentId}/reject`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({ note: 'TrxID not found in wallet' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.payment.status, 'failed');
  assert.equal(body.payment.claimStatus, 'rejected');
  assert.equal(body.payment.reviewNote, 'TrxID not found in wallet');
  assert.ok(body.payment.reviewedAt);

  const after = (await (await request('/api/subscription', { cookie: ownerB.cookie, headers: tenantB.headers })).json()).subscription;
  assert.equal(after.currentPeriodEnd, before.currentPeriodEnd);
  assert.equal(after.status, 'trial');

  const again = await request(`/api/admin/claims/${claimB.paymentId}/reject`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'CLAIM_NOT_PENDING');

  // The tenant sees the rejected claim in their own history.
  const payments = (await (await request('/api/subscription/payments', { cookie: ownerB.cookie, headers: tenantB.headers })).json()).payments;
  const mine = payments.find((p) => p.transactionId === claimB.transactionId);
  assert.equal(mine.claimStatus, 'rejected');
  assert.equal(mine.status, 'failed');
});

test('existing manual extend endpoint still works; overview reflects approvals + extension', async () => {
  const res = await request(`/api/admin/subscriptions/${tenantB.businessId}/extend`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({ months: 1, note: 'Paid cash at office' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.payment.method, 'manual');
  assert.equal(body.payment.status, 'completed');
  assert.equal(body.subscription.status, 'active');

  const overview = await (await request('/api/admin/overview', { cookie: adminUser.cookie })).json();
  assert.equal(overview.stats.totalBusinesses, 2);
  assert.equal(overview.stats.trialsActive, 0);
  assert.equal(overview.stats.paidActive, 2);
  assert.equal(overview.stats.expired, 0);
  // Approved claim 269500 + manual extension 49900, both completed this month.
  assert.equal(overview.stats.paymentsThisMonthPoisha, 319400);

  const detailB = await (await request(`/api/admin/businesses/${tenantB.businessId}`, { cookie: adminUser.cookie })).json();
  assert.equal(detailB.subscription.status, 'active');
  assert.equal(detailB.payments.length, 2);
  assert.equal(detailB.payments[0].method, 'manual');
});

test('expired business: backdated subscription counts as expired everywhere', async () => {
  const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const businessC = await Business.create({ name: unique('Closed Gas'), slug: unique('closed-gas').toLowerCase() });
  const ownerC = await createAuthUser('adm-owner-c');
  await BusinessMember.create({ businessId: businessC._id, userId: ownerC.user._id, role: 'owner' });
  await Subscription.create({
    businessId: businessC._id,
    status: 'trial',
    trialEndsAt: past,
    currentPeriodStart: new Date(past.getTime() - 30 * 24 * 60 * 60 * 1000),
    currentPeriodEnd: past,
  });

  const overview = await (await request('/api/admin/overview', { cookie: adminUser.cookie })).json();
  assert.equal(overview.stats.totalBusinesses, 3);
  assert.equal(overview.stats.expired, 1);
  assert.equal(overview.recentBusinesses[0].businessId, String(businessC._id));
  assert.equal(overview.recentBusinesses[0].subscriptionStatus, 'expired');

  const expiredList = await (await request('/api/admin/businesses?status=expired', { cookie: adminUser.cookie })).json();
  assert.deepEqual(expiredList.businesses.map((b) => b.businessId), [String(businessC._id)]);
  assert.equal(expiredList.businesses[0].subscription.daysLeft, 0);
});

let tenantD;
test('dealer delete setup: a fresh dealer business to soft-delete', async () => {
  const ownerD = await createAuthUser('adm-owner-d');
  const createdD = await request('/api/businesses', {
    method: 'POST', cookie: ownerD.cookie,
    body: JSON.stringify({ name: unique('Delta LPG'), contact: { phone: '01633333333', email: ownerD.email } }),
  });
  assert.equal(createdD.status, 201);
  const businessD = (await createdD.json()).business;
  tenantD = { businessId: String(businessD._id), name: businessD.name };
  assert.ok(await Business.findById(tenantD.businessId));
});

test('soft-delete: deleted=only lists ONLY soft-deleted dealers; default list excludes them', async () => {
  const deleted = await request(`/api/admin/dealers/${tenantD.businessId}/delete`, {
    method: 'POST', cookie: adminUser.cookie, body: JSON.stringify({}),
  });
  assert.equal(deleted.status, 200);
  const deletedBody = await deleted.json();
  assert.equal(deletedBody.business.businessId, tenantD.businessId);
  assert.equal(deletedBody.business.status, 'deleted');
  assert.ok(deletedBody.business.deletedAt);

  const onlyDeleted = await (await request('/api/admin/businesses?deleted=only', { cookie: adminUser.cookie })).json();
  const onlyIds = onlyDeleted.businesses.map((b) => b.businessId);
  assert.ok(onlyIds.includes(tenantD.businessId), 'soft-deleted dealer must appear in deleted=only');
  assert.ok(!onlyIds.includes(tenantA.businessId), 'active dealer must NOT appear in deleted=only');
  assert.ok(onlyDeleted.businesses.every((b) => b.businessId === tenantD.businessId || b.deletedAt));

  const defaults = await (await request('/api/admin/businesses', { cookie: adminUser.cookie })).json();
  const defaultIds = defaults.businesses.map((b) => b.businessId);
  assert.ok(!defaultIds.includes(tenantD.businessId), 'default list must exclude the soft-deleted dealer');
  assert.ok(defaultIds.includes(tenantA.businessId), 'default list still includes active dealers');
});

test('permanent erase: ACTIVE dealer is rejected and survives; soft-deleted dealer is erased', async () => {
  const activeErase = await request(`/api/admin/dealers/${tenantA.businessId}/permanent`, {
    method: 'DELETE', cookie: adminUser.cookie,
  });
  assert.ok(activeErase.status >= 400 && activeErase.status < 500, `expected 4xx, got ${activeErase.status}`);
  assert.equal((await activeErase.json()).code, 'BUSINESS_NOT_DELETED');
  assert.ok(await Business.findById(tenantA.businessId), 'active business must still exist after rejected erase');

  const erased = await request(`/api/admin/dealers/${tenantD.businessId}/permanent`, {
    method: 'DELETE', cookie: adminUser.cookie,
  });
  assert.equal(erased.status, 200);
  const erasedBody = await erased.json();
  assert.equal(erasedBody.deleted, true);
  assert.equal(erasedBody.businessId, tenantD.businessId);
  assert.equal(await Business.findById(tenantD.businessId), null, 'soft-deleted business must be gone after permanent erase');

  const onlyDeleted = await (await request('/api/admin/businesses?deleted=only', { cookie: adminUser.cookie })).json();
  assert.ok(!onlyDeleted.businesses.map((b) => b.businessId).includes(tenantD.businessId));
});

// ---------- permanent erase: completeness, rollback, restore race ----------

const eraseSeed = {};
const nativeDb = () => mongoose.connection.db;

test('permanent erase coverage: TENANT_MODELS covers every model carrying a businessId', async () => {
  const { readdir } = await import('node:fs/promises');
  const { TENANT_MODELS } = await import('../src/modules/admin.service.js');
  const files = (await readdir(new URL('../src/modules/', import.meta.url)))
    .filter((name) => name.endsWith('.model.js'));
  assert.ok(files.length >= 25, 'model inventory must not shrink silently');
  for (const file of files) {
    const Model = (await import(`../src/modules/${file}`)).default;
    if (Model.schema.path('businessId')) {
      assert.ok(
        TENANT_MODELS.includes(Model),
        `${Model.modelName} (${file}) carries businessId but is missing from TENANT_MODELS`,
      );
    }
  }
  // The two collections the old list omitted, named explicitly.
  const names = TENANT_MODELS.map((Model) => Model.modelName);
  assert.ok(names.includes('DeliveryTrip'));
  assert.ok(names.includes('Notification'));
});

test('permanent erase setup: seeded dealer with a row in every tenant collection', async () => {
  const { TENANT_MODELS } = await import('../src/modules/admin.service.js');
  const business = await Business.create({
    name: unique('Erase LPG'), slug: unique('erase-lpg').toLowerCase(), status: 'deleted', deletedAt: new Date(),
  });
  eraseSeed.businessId = business._id;

  const mkUser = async (label, platformRole = 'none') => {
    const _id = new mongoose.Types.ObjectId();
    const email = `${label}-${randomBytes(6).toString('hex')}@example.test`;
    await User.collection.insertOne({
      _id, name: label, email, status: 'active', platformRole, emailVerified: false,
    });
    return { _id, email };
  };
  eraseSeed.soleOwner = await mkUser('erase-sole-owner');
  eraseSeed.soleStaff = await mkUser('erase-sole-staff');
  // The platform super-admin (partial unique index allows only one) whose
  // only membership is here: account must survive.
  eraseSeed.soleAdmin = { _id: adminUser.user._id, email: adminUser.email };
  // ownerA also belongs to tenantA: shared identity must survive untouched.
  eraseSeed.sharedUserId = ownerA.user._id;

  for (const [userId, role] of [
    [eraseSeed.soleOwner._id, 'owner'],
    [eraseSeed.soleStaff._id, 'staff'],
    [eraseSeed.soleAdmin._id, 'staff'],
    [eraseSeed.sharedUserId, 'staff'],
  ]) {
    await BusinessMember.collection.insertOne({
      businessId: business._id, userId, role, status: 'active',
    });
  }

  // One marker row per tenant collection (native insert: required-field
  // validation is irrelevant to whether the erase reaches the row).
  for (const Model of TENANT_MODELS) {
    await Model.collection.insertOne({ businessId: business._id, eraseMarker: 'erase-me' });
  }
  // Shared catalog + another tenant's rows must survive.
  const Brand = (await import('../src/modules/brand.model.js')).default;
  const DeliveryTrip = (await import('../src/modules/delivery-trip.model.js')).default;
  await Brand.collection.insertOne({ businessId: null, eraseMarker: 'shared-keep' });
  await DeliveryTrip.collection.insertOne({
    businessId: new mongoose.Types.ObjectId(tenantA.businessId), eraseMarker: 'other-tenant-keep',
  });

  // Better Auth rows in BOTH key shapes: ObjectId (what the adapter and
  // staff.service actually write) and legacy string.
  for (const user of [eraseSeed.soleOwner, eraseSeed.soleStaff]) {
    await nativeDb().collection('session').insertMany([
      { userId: user._id, token: `tok-oid-${user.email}` },
      { userId: String(user._id), token: `tok-str-${user.email}` },
    ]);
    await nativeDb().collection('account').insertMany([
      { userId: user._id, providerId: 'credential', accountId: String(user._id) },
      { userId: String(user._id), providerId: 'credential', accountId: String(user._id) },
    ]);
    await nativeDb().collection('verification').insertOne({
      identifier: user.email, value: 'reset-token',
    });
    // The REAL Better Auth shapes (password.mjs / update-user.mjs):
    // token in the identifier, owner userId (string) in `value`. The
    // old email-only purge left these live reset tokens behind.
    await nativeDb().collection('verification').insertMany([
      { identifier: `reset-password:tok-${user.email}`, value: String(user._id) },
      { identifier: `reset-password:tok-oid-${user.email}`, value: user._id },
      { identifier: `delete-account-tok-${user.email}`, value: String(user._id) },
    ]);
  }
  await nativeDb().collection('session').insertOne({
    userId: eraseSeed.sharedUserId, token: 'tok-shared-keep',
  });
  // Shared and super-admin users keep their verification rows too.
  await nativeDb().collection('verification').insertMany([
    { identifier: 'reset-password:tok-shared-keep', value: String(eraseSeed.sharedUserId) },
    { identifier: 'reset-password:tok-admin-keep', value: String(eraseSeed.soleAdmin._id) },
  ]);
});

test('permanent erase rollback: a mid-erase failure leaves every row and the claim untouched', async () => {
  const { adminPermanentDeleteDealer, TENANT_MODELS } = await import('../src/modules/admin.service.js');
  const Sale = (await import('../src/modules/sale.model.js')).default;
  const original = Sale.collection.deleteMany;
  Sale.collection.deleteMany = async () => { throw new Error('injected erase failure'); };
  try {
    await assert.rejects(
      adminPermanentDeleteDealer({ businessId: eraseSeed.businessId, adminId: adminUser.user._id }),
      /injected erase failure/,
    );
  } finally {
    Sale.collection.deleteMany = original;
  }
  const business = await Business.collection.findOne({ _id: eraseSeed.businessId });
  assert.ok(business, 'business must survive a rolled-back erase');
  assert.equal(business.status, 'deleted');
  assert.equal(business.permanentDeleteClaimedAt, undefined, 'claim must roll back with the erase');
  for (const Model of TENANT_MODELS) {
    assert.ok(
      await Model.collection.countDocuments({ businessId: eraseSeed.businessId }) > 0,
      `${Model.modelName} rows must survive a rolled-back erase`,
    );
  }
  assert.ok(await User.findById(eraseSeed.soleOwner._id), 'sole owner must survive rollback');
  assert.ok(await nativeDb().collection('session').countDocuments({ userId: eraseSeed.soleOwner._id }) > 0);
});

test('permanent erase completeness: all tenant rows, sole users and auth rows gone; shared kept', async () => {
  const { adminPermanentDeleteDealer, TENANT_MODELS } = await import('../src/modules/admin.service.js');
  const result = await adminPermanentDeleteDealer({
    businessId: eraseSeed.businessId, adminId: adminUser.user._id,
  });
  assert.equal(result.deleted, true);
  assert.ok(result.removedDocuments >= TENANT_MODELS.length);
  assert.equal(result.removedUsers, 2, 'sole owner + sole staff; shared user and super-admin kept');

  assert.equal(await Business.findById(eraseSeed.businessId), null);
  for (const Model of TENANT_MODELS) {
    assert.equal(
      await Model.collection.countDocuments({ businessId: eraseSeed.businessId }), 0,
      `${Model.modelName} must have no rows left for the erased business`,
    );
  }
  const Brand = (await import('../src/modules/brand.model.js')).default;
  const DeliveryTrip = (await import('../src/modules/delivery-trip.model.js')).default;
  assert.equal(await Brand.collection.countDocuments({ eraseMarker: 'shared-keep' }), 1);
  assert.equal(await DeliveryTrip.collection.countDocuments({ eraseMarker: 'other-tenant-keep' }), 1);

  for (const user of [eraseSeed.soleOwner, eraseSeed.soleStaff]) {
    assert.equal(await User.findById(user._id), null, 'sole-membership user must be erased');
    assert.equal(await nativeDb().collection('session').countDocuments({
      userId: { $in: [user._id, String(user._id)] },
    }), 0, 'sessions in both key shapes must be purged');
    assert.equal(await nativeDb().collection('account').countDocuments({
      $or: [{ userId: { $in: [user._id, String(user._id)] } }, { accountId: String(user._id) }],
    }), 0, 'credential accounts must be purged');
    assert.equal(await nativeDb().collection('verification').countDocuments({
      identifier: user.email,
    }), 0, 'verification rows keyed by email must be purged');
    assert.equal(await nativeDb().collection('verification').countDocuments({
      value: { $in: [user._id, String(user._id)] },
    }), 0, 'reset/delete verification rows owned via value=userId must be purged');
  }
  assert.ok(await User.findById(eraseSeed.sharedUserId), 'shared user must keep their account');
  assert.equal(await nativeDb().collection('session').countDocuments({ token: 'tok-shared-keep' }), 1);
  assert.equal(await nativeDb().collection('verification').countDocuments({
    identifier: 'reset-password:tok-shared-keep',
  }), 1, 'shared user verification row must survive');
  assert.ok(await User.findById(eraseSeed.soleAdmin._id), 'super-admin account must never be erased');
  assert.equal(await nativeDb().collection('verification').countDocuments({
    identifier: 'reset-password:tok-admin-keep',
  }), 1, 'super-admin verification row must survive');
});

test('restore vs permanent erase race: exactly one wins, never a half-erased restore', async () => {
  const { adminPermanentDeleteDealer, adminRestoreDealer } = await import('../src/modules/admin.service.js');
  const Notification = (await import('../src/modules/notification.model.js')).default;
  const business = await Business.create({
    name: unique('Race LPG'), slug: unique('race-lpg').toLowerCase(), status: 'deleted', deletedAt: new Date(),
  });
  await Notification.collection.insertOne({ businessId: business._id, eraseMarker: 'race' });

  const [restore, erase] = await Promise.allSettled([
    adminRestoreDealer({ businessId: business._id, adminId: adminUser.user._id }),
    adminPermanentDeleteDealer({ businessId: business._id, adminId: adminUser.user._id }),
  ]);
  assert.notEqual(restore.status, erase.status, 'exactly one of restore/erase may succeed');
  const after = await Business.collection.findOne({ _id: business._id });
  const markers = await Notification.collection.countDocuments({ businessId: business._id });
  if (erase.status === 'fulfilled') {
    assert.equal(after, null, 'erased business must be gone, not restored');
    assert.equal(markers, 0);
  } else {
    assert.equal(after.status, 'active', 'restored business must be fully intact');
    assert.equal(after.permanentDeleteClaimedAt, undefined);
    assert.equal(markers, 1, 'restored business keeps its data');
    // Clean up so later suites see an empty database.
    await Business.collection.updateOne(
      { _id: business._id }, { $set: { status: 'deleted', deletedAt: new Date() } },
    );
    await adminPermanentDeleteDealer({ businessId: business._id, adminId: adminUser.user._id });
  }
});

test('restore vs LARGE permanent erase: never a raw WriteConflict, state stays consistent', async () => {
  const { adminPermanentDeleteDealer, adminRestoreDealer } = await import('../src/modules/admin.service.js');
  const Notification = (await import('../src/modules/notification.model.js')).default;
  const business = await Business.create({
    name: unique('Big Erase LPG'), slug: unique('big-erase-lpg').toLowerCase(),
    status: 'deleted', deletedAt: new Date(),
  });
  // Enough tenant rows that the erase transaction holds the business
  // row long enough for restore's guarded update to WriteConflict.
  const markers = Array.from({ length: 5000 }, () => ({
    businessId: business._id, eraseMarker: 'big-erase',
  }));
  await Notification.collection.insertMany(markers);

  const [restore, erase] = await Promise.allSettled([
    adminRestoreDealer({ businessId: business._id, adminId: adminUser.user._id }),
    adminPermanentDeleteDealer({ businessId: business._id, adminId: adminUser.user._id }),
  ]);

  // The defect: restore leaked raw Mongo 112 (HTTP 500). Now it either
  // lands first, 404s after the erase commits, or ends in the clean
  // DEALER_ERASE_IN_PROGRESS 409 after the backoff budget.
  if (restore.status === 'rejected') {
    assert.notEqual(restore.reason.code, 112, 'raw WriteConflict must never surface');
    assert.ok(
      ['BUSINESS_NOT_FOUND', 'DEALER_ERASE_IN_PROGRESS'].includes(restore.reason.code),
      `restore must fail cleanly, got code=${restore.reason.code}`,
    );
    assert.ok([404, 409].includes(restore.reason.status));
  }
  assert.notEqual(restore.status, erase.status, 'exactly one of restore/erase may succeed');
  const after = await Business.collection.findOne({ _id: business._id });
  const remaining = await Notification.collection.countDocuments({ businessId: business._id });
  if (erase.status === 'fulfilled') {
    assert.equal(after, null, 'erased business must be gone, not restored');
    assert.equal(remaining, 0);
  } else {
    assert.equal(erase.reason.code, 'BUSINESS_NOT_DELETED');
    assert.equal(after.status, 'active', 'restored business must be fully intact');
    assert.equal(after.permanentDeleteClaimedAt, undefined);
    assert.equal(remaining, 5000, 'restored business keeps every row');
    // Clean up so later suites see an empty database.
    await Business.collection.updateOne(
      { _id: business._id }, { $set: { status: 'deleted', deletedAt: new Date() } },
    );
    await adminPermanentDeleteDealer({ businessId: business._id, adminId: adminUser.user._id });
  }
});
