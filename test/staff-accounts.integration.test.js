import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';
import { seedTrialSubscription } from './support/trial-subscription.js';

/**
 * Staff (salesman) accounts + RBAC.
 *
 * Public sign-up is DISABLED in this suite's config (the production
 * default) — staff creation must work anyway, because the owner sets
 * the staff password. Covers: owner creates staff -> staff signs in ->
 * staff sells/collects/adds customer -> staff 403 everywhere money or
 * management lives -> owner sees staff list/activity with today totals
 * -> password reset kills old password + old sessions -> suspended /
 * removed staff blocked -> expired subscription locks staff too.
 */
const ownerPassword = 'correct horse battery staple';
const staffPassword = 'salesman-secret-123';
const newStaffPassword = 'salesman-new-secret-456';
const staffName = 'Rahim Salesman';
const staffEmail = `staff-${randomBytes(8).toString('hex')}@example.test`;

let server;
let baseUrl;
let origin;
let auth;
let User;
let Business;
let BusinessMember;
let Product;
let Stock;
let Subscription;
let owner;
let business;
let headers;
let product;
let openingDueCustomer;
let staffId;
let staffCookie;
let staffCustomer;
let staffSale;

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  [User, Business, BusinessMember, Product, Stock, Subscription] = await Promise.all([
    import('../src/modules/user.model.js').then((m) => m.default),
    import('../src/modules/business.model.js').then((m) => m.default),
    import('../src/modules/business-member.model.js').then((m) => m.default),
    import('../src/modules/product.model.js').then((m) => m.default),
    import('../src/modules/stock.model.js').then((m) => m.default),
    import('../src/modules/subscription.model.js').then((m) => m.default),
  ]);

  const portServer = http.createServer();
  await new Promise((resolve, reject) => portServer.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  baseUrl = origin;
  // No signUpEnabled flag: public sign-up stays OFF (fail closed).
  const config = {
    baseURL: origin,
    secret: 'staff-test-secret-staff-test-secret-123456',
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
    method,
    agent: false,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      origin,
      ...(cookie ? { cookie } : {}),
      ...extra,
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

// Each sign-in gets its own client IP so the auth rate limit (10/min/IP)
// never interferes with the suite.
const signIn = (email, password) => request('/api/auth/sign-in/email', {
  method: 'POST',
  body: JSON.stringify({ email, password }),
  headers: { 'x-gashisab-client-ip': `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}` },
});

const createOwner = async () => {
  const context = await auth.$context;
  const email = `owner-${randomBytes(8).toString('hex')}@example.test`;
  const createdUser = await context.internalAdapter.createUser(
    { name: 'Dealer Owner', email, emailVerified: false, status: 'active' },
    { method: 'email-password' },
  );
  await context.internalAdapter.createAccount({
    accountId: createdUser.id,
    providerId: 'credential',
    userId: createdUser.id,
    password: await context.password.hash(ownerPassword),
  });
  const loginRes = await signIn(email, ownerPassword);
  assert.equal(loginRes.status, 200);
  return { user: await User.findById(createdUser.id), cookie: cookieFrom(loginRes), email };
};

test('setup: owner, business with trial, product + stock, opening-due customer', async () => {
  owner = await createOwner();
  business = await Business.create({
    name: 'Staff Test LPG',
    slug: `staff-test-${Date.now()}`,
    status: 'active',
  });
  await BusinessMember.create({ businessId: business._id, userId: owner.user._id, role: 'owner', status: 'active' });
  await seedTrialSubscription(business._id);
  headers = { 'x-business-id': String(business._id) };
  product = await Product.create({
    businessId: business._id, kind: 'lpg_cylinder', brand: 'omera', cylinderSizeKg: 12,
    purchasePrice: 100000, sellingPrice: 150000, status: 'active',
  });
  await Stock.create({ businessId: business._id, productId: product._id, warehouseId: null, newQty: 10, fullQty: 10 });

  const created = await request('/api/customers', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ name: 'Opening Due Customer', mobile: '01711111111', openingDuePoisha: 50000 }),
  });
  assert.equal(created.status, 201);
  openingDueCustomer = (await created.json()).customer;
});

test('owner creates staff account; staff signs in with dealer-set password', async () => {
  const created = await request('/api/businesses/staff', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ name: staffName, email: staffEmail, password: staffPassword, phone: '01812345678' }),
  });
  assert.equal(created.status, 201);
  const { staff } = await created.json();
  staffId = staff.userId;
  assert.ok(staffId);
  assert.equal(staff.name, staffName);
  assert.equal(staff.email, staffEmail);
  assert.equal(staff.phone, '01812345678');
  assert.equal(staff.role, 'staff');
  assert.equal(staff.status, 'active');

  const login = await signIn(staffEmail, staffPassword);
  assert.equal(login.status, 200);
  staffCookie = cookieFrom(login);
  assert.ok(staffCookie);

  // Business list carries the caller's role (staff sees role: staff).
  const list = await request('/api/businesses', { cookie: staffCookie });
  assert.equal(list.status, 200);
  const businesses = (await list.json()).businesses;
  assert.equal(businesses.length, 1);
  assert.equal(businesses[0].role, 'staff');
});

test('duplicate staff email is a clear 409; staff password policy is 12-128', async () => {
  const duplicate = await request('/api/businesses/staff', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ name: 'Copy', email: staffEmail.toUpperCase(), password: staffPassword }),
  });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, 'STAFF_EMAIL_EXISTS');

  // P0 regression: frontend once promised 6+, backend/login require
  // 12-128. 11 chars (and 129) must be rejected at creation, never
  // creating an account that cannot sign in.
  for (const password of ['12345678901', 'x'.repeat(129)]) {
    const weak = await request('/api/businesses/staff', {
      method: 'POST', cookie: owner.cookie, headers,
      body: JSON.stringify({ name: 'Weak', email: `weak-${randomBytes(4).toString('hex')}@example.test`, password }),
    });
    assert.equal(weak.status, 400);
    assert.equal((await weak.json()).code, 'INVALID_PASSWORD');
  }

});

test('staff adds a customer, creates a sale, collects sale due + opening due', async () => {
  const customerRes = await request('/api/customers', {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({ name: 'Staff Customer', mobile: '01722222222' }),
  });
  assert.equal(customerRes.status, 201);
  staffCustomer = (await customerRes.json()).customer;

  const saleRes = await request('/api/sales', {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({
      customerId: staffCustomer._id,
      items: [{ productId: String(product._id), quantity: 2, unitSellingPricePoisha: 150000 }],
      idempotencyKey: 'staff-sale-1',
    }),
  });
  assert.equal(saleRes.status, 201);
  staffSale = (await saleRes.json()).sale;
  assert.equal(staffSale.total, 300000);
  assert.equal(String(staffSale.createdBy), String(staffId));

  const paymentRes = await request(`/api/sales/${staffSale._id}/payments`, {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({ amountPoisha: 100000, method: 'cash', idempotencyKey: 'staff-pay-1' }),
  });
  assert.equal(paymentRes.status, 201);
  assert.equal(String((await paymentRes.json()).payment.receivedBy), String(staffId));

  const openingRes = await request(`/api/customers/${openingDueCustomer._id}/opening-due/payments`, {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({ amountPoisha: 20000, method: 'bkash', idempotencyKey: 'staff-opening-1' }),
  });
  assert.equal(openingRes.status, 201);
});

test('sales/payments carry soldByName + receivedByName (list, detail, report)', async () => {
  const list = await request('/api/sales', { cookie: owner.cookie, headers });
  assert.equal(list.status, 200);
  const sale = (await list.json()).sales.find((s) => String(s._id) === String(staffSale._id));
  assert.equal(sale.soldByName, staffName);

  const detail = await request(`/api/sales/${staffSale._id}`, { cookie: owner.cookie, headers });
  assert.equal((await detail.json()).sale.soldByName, staffName);

  const payments = await request(`/api/sales/${staffSale._id}/payments`, { cookie: owner.cookie, headers });
  assert.equal((await payments.json()).payments[0].receivedByName, staffName);

  const dhakaToday = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const report = await request(`/api/reports/sales?from=${dhakaToday}&to=${dhakaToday}`, { cookie: owner.cookie, headers });
  assert.equal(report.status, 200);
  const row = (await report.json()).report.items.find((s) => String(s._id) === String(staffSale._id));
  assert.equal(row.soldByName, staffName);
});

test('staff allowed reads: customers, sales, stock, catalog, warehouses, subscription status', async () => {
  for (const path of [
    '/api/customers',
    `/api/customers/${staffCustomer._id}`,
    `/api/customers/${staffCustomer._id}/due`,
    '/api/sales',
    `/api/sales/${staffSale._id}`,
    `/api/inventory/stock?productId=${product._id}`,
    '/api/catalog/products',
    '/api/warehouses',
    '/api/subscription',
  ]) {
    const res = await request(path, { cookie: staffCookie, headers });
    assert.equal(res.status, 200, `staff GET ${path}`);
  }
});

test('staff denied (403): money/management modules, reads included', async () => {
  const denied = [
    ['GET', '/api/purchases'],
    ['POST', '/api/purchases'],
    ['GET', '/api/expenses'],
    ['POST', '/api/expenses'],
    ['GET', '/api/expense-categories'],
    ['GET', '/api/suppliers'],
    ['POST', '/api/suppliers'],
    ['GET', '/api/refill-batches'],
    ['GET', '/api/refill-rates'],
    ['POST', '/api/refills/payments'],
    ['GET', '/api/reports/dashboard'],
    ['GET', '/api/reports/sales?from=2026-01-01&to=2026-01-31'],
    ['GET', '/api/automation/notifications'],
    ['POST', '/api/automation/run-now'],
    ['POST', '/api/catalog/products'],
    ['POST', '/api/inventory/adjustments'],
    ['POST', '/api/inventory/opening-stock'],
    ['PATCH', `/api/customers/${staffCustomer._id}`],
    ['POST', `/api/customers/${staffCustomer._id}/deactivate`],
    ['GET', '/api/subscription/payments'],
    ['POST', '/api/subscription/checkout'],
    ['POST', '/api/subscription/claims'],
    ['POST', '/api/subscription/cancel-request'],
    ['PATCH', `/api/businesses/${business._id}`],
    ['PATCH', `/api/businesses/members/${staffId}`],
    ['DELETE', `/api/businesses/members/${staffId}`],
    ['GET', '/api/businesses/staff'],
    ['POST', '/api/businesses/staff'],
    ['GET', '/api/businesses/staff/activity'],
    ['POST', `/api/businesses/staff/${staffId}/reset-password`],
    ['PATCH', '/api/warehouses/config/multi-warehouse'],
    ['GET', '/api/sales/reconciliation/stock'],
    ['GET', '/api/inventory/reconciliation'],
  ];
  for (const [method, path] of denied) {
    const res = await request(path, {
      method, cookie: staffCookie, headers,
      body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify({}),
    });
    assert.equal(res.status, 403, `staff ${method} ${path} should be 403, got ${res.status}`);
  }
  // There is no sale cancel/return route at all (owner gets 404 too),
  // so staff can never cancel a sale through the API.
  const cancel = await request(`/api/sales/${staffSale._id}/cancel`, {
    method: 'POST', cookie: owner.cookie, headers, body: JSON.stringify({}),
  });
  assert.equal(cancel.status, 404);
});

test('owner staff list + staff me/today show today totals', async () => {
  const list = await request('/api/businesses/staff', { cookie: owner.cookie, headers });
  assert.equal(list.status, 200);
  const staff = (await list.json()).staff;
  assert.equal(staff.length, 1);
  assert.equal(String(staff[0].userId), String(staffId));
  assert.equal(staff[0].name, staffName);
  assert.equal(staff[0].email, staffEmail);
  assert.equal(staff[0].phone, '01812345678');
  assert.equal(staff[0].status, 'active');
  assert.equal(staff[0].todaySalesCount, 1);
  assert.equal(staff[0].todaySalesAmountPoisha, 300000);
  assert.equal(staff[0].todayCollectedPoisha, 120000); // 100000 sale due + 20000 opening due

  const mine = await request('/api/businesses/staff/me/today', { cookie: staffCookie, headers });
  assert.equal(mine.status, 200);
  const today = (await mine.json()).today;
  assert.equal(today.todaySalesCount, 1);
  assert.equal(today.todaySalesAmountPoisha, 300000);
  assert.equal(today.todayCollectedPoisha, 120000);
});

test('owner activity shows staff sale + collections, filterable by userId', async () => {
  const res = await request('/api/businesses/staff/activity', { cookie: owner.cookie, headers });
  assert.equal(res.status, 200);
  const activity = (await res.json()).activity;
  assert.equal(activity.length, 3);
  const sale = activity.find((a) => a.type === 'sale');
  assert.equal(sale.staffName, staffName);
  assert.equal(sale.amountPoisha, 300000);
  assert.equal(sale.customerName, 'Staff Customer');
  assert.equal(sale.invoiceNumber, staffSale.invoiceNumber);
  const collections = activity.filter((a) => a.type === 'collection');
  assert.deepEqual(collections.map((a) => a.amountPoisha).sort((x, y) => x - y), [20000, 100000]);
  assert.ok(collections.every((a) => a.staffName === staffName));

  const filtered = await request(`/api/businesses/staff/activity?userId=${staffId}`, { cookie: owner.cookie, headers });
  assert.equal((await filtered.json()).activity.length, 3);
  const ownerOnly = await request(`/api/businesses/staff/activity?userId=${owner.user._id}`, { cookie: owner.cookie, headers });
  assert.equal((await ownerOnly.json()).activity.length, 0);
});

test('owner monthly hisab shows every day of the month + totals', async () => {
  const res = await request(`/api/businesses/staff/${staffId}/monthly`, { cookie: owner.cookie, headers });
  assert.equal(res.status, 200);
  const monthly = (await res.json()).monthly;
  assert.match(monthly.month, /^\d{4}-\d{2}$/);
  assert.ok(monthly.days.length >= 28 && monthly.days.length <= 31);
  assert.equal(monthly.totals.salesCount, 1);
  assert.equal(monthly.totals.salesAmountPoisha, 300000);
  assert.equal(monthly.totals.collectedPoisha, 120000);
  const active = monthly.days.filter((d) => d.salesCount > 0);
  assert.equal(active.length, 1);
  assert.equal(active[0].collectedPoisha, 120000);

  const empty = await request(`/api/businesses/staff/${staffId}/monthly?month=2020-01`, { cookie: owner.cookie, headers });
  assert.equal(empty.status, 200);
  const emptyMonthly = (await empty.json()).monthly;
  assert.equal(emptyMonthly.days.length, 31);
  assert.equal(emptyMonthly.totals.salesCount, 0);

  const bad = await request(`/api/businesses/staff/${staffId}/monthly?month=2026-13`, { cookie: owner.cookie, headers });
  assert.equal(bad.status, 400);
  const notStaff = await request(`/api/businesses/staff/${owner.user._id}/monthly`, { cookie: owner.cookie, headers });
  assert.equal(notStaff.status, 404);
});

test('owner resets staff password: old password + old session die, new works', async () => {
  // P0 regression: reset follows the same 12-128 policy; an 11-char
  // reset is rejected and the current password keeps working.
  const weakReset = await request(`/api/businesses/staff/${staffId}/reset-password`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ password: '12345678901' }),
  });
  assert.equal(weakReset.status, 400);
  assert.equal((await weakReset.json()).code, 'INVALID_PASSWORD');
  const stillWorks = await signIn(staffEmail, staffPassword);
  assert.equal(stillWorks.status, 200);

  // Boundary: exactly 12 characters is accepted and can sign in.
  const boundaryReset = await request(`/api/businesses/staff/${staffId}/reset-password`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ password: '123456789012' }),
  });
  assert.equal(boundaryReset.status, 200);
  const boundaryLogin = await signIn(staffEmail, '123456789012');
  assert.equal(boundaryLogin.status, 200);

  const reset = await request(`/api/businesses/staff/${staffId}/reset-password`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ password: newStaffPassword }),
  });
  assert.equal(reset.status, 200);

  const oldLogin = await signIn(staffEmail, staffPassword);
  assert.equal(oldLogin.status, 401);

  // The session issued before the reset is invalidated.
  const stale = await request('/api/businesses', { cookie: staffCookie });
  assert.equal(stale.status, 401);

  const newLogin = await signIn(staffEmail, newStaffPassword);
  assert.equal(newLogin.status, 200);
  staffCookie = cookieFrom(newLogin);
});

test('suspended staff is blocked; reactivated staff works again', async () => {
  const suspend = await request(`/api/businesses/members/${staffId}`, {
    method: 'PATCH', cookie: owner.cookie, headers,
    body: JSON.stringify({ status: 'suspended' }),
  });
  assert.equal(suspend.status, 200);

  const blocked = await request('/api/sales', { cookie: staffCookie, headers });
  assert.equal(blocked.status, 403);

  const reactivate = await request(`/api/businesses/members/${staffId}`, {
    method: 'PATCH', cookie: owner.cookie, headers,
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(reactivate.status, 200);
  const ok = await request('/api/sales', { cookie: staffCookie, headers });
  assert.equal(ok.status, 200);
});

test('expired subscription blocks staff sale and staff creation', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  await Subscription.updateOne(
    { businessId: business._id },
    { $set: { currentPeriodStart: new Date(Date.now() - 40 * DAY), currentPeriodEnd: new Date(Date.now() - DAY) } },
  );

  const sale = await request('/api/sales', {
    method: 'POST', cookie: staffCookie, headers,
    body: JSON.stringify({
      customerId: staffCustomer._id,
      items: [{ productId: String(product._id), quantity: 1, unitSellingPricePoisha: 150000 }],
      idempotencyKey: 'staff-sale-locked',
    }),
  });
  assert.equal(sale.status, 403);
  assert.equal((await sale.json()).code, 'SUBSCRIPTION_INACTIVE');

  const create = await request('/api/businesses/staff', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({
      name: 'Second Staff',
      email: `staff2-${randomBytes(4).toString('hex')}@example.test`,
      password: staffPassword,
    }),
  });
  assert.equal(create.status, 403);
  assert.equal((await create.json()).code, 'SUBSCRIPTION_INACTIVE');

  // Restore the trial for the remaining tests.
  await Subscription.updateOne(
    { businessId: business._id },
    { $set: { currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * DAY) } },
  );
});

test('employer cannot reset password of staff who owns/works at another business', async () => {
  // Attack scenario: the staff login is GLOBAL and any user can create
  // their own business. Staff does so here and becomes its owner.
  const ownBusiness = await request('/api/businesses', {
    method: 'POST', cookie: staffCookie,
    body: JSON.stringify({
      name: 'Staff Own LPG',
      slug: `staff-own-${randomBytes(6).toString('hex')}`,
    }),
  });
  assert.equal(ownBusiness.status, 201);
  const staffOwnBusiness = (await ownBusiness.json()).business;

  // The employer resetting the global password now would take over
  // that business — it must be blocked, and the staff password the
  // employer chose must NOT work.
  const takeoverPassword = 'employer-takeover-123';
  const blocked = await request(`/api/businesses/staff/${staffId}/reset-password`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ password: takeoverPassword }),
  });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'STAFF_PASSWORD_RESET_BLOCKED');
  assert.equal((await signIn(staffEmail, takeoverPassword)).status, 401);
  // Staff's real password + session are untouched.
  assert.equal((await signIn(staffEmail, newStaffPassword)).status, 200);
  assert.equal((await request('/api/businesses', { cookie: staffCookie })).status, 200);

  // Legitimate reset still works for a staff account whose ONLY
  // membership is this business.
  const staff2Email = `staff2-${randomBytes(8).toString('hex')}@example.test`;
  const created2 = await request('/api/businesses/staff', {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ name: 'Second Salesman', email: staff2Email, password: staffPassword }),
  });
  assert.equal(created2.status, 201);
  const staff2Id = (await created2.json()).staff.userId;
  const legitReset = await request(`/api/businesses/staff/${staff2Id}/reset-password`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ password: newStaffPassword }),
  });
  assert.equal(legitReset.status, 200);
  assert.equal((await signIn(staff2Email, newStaffPassword)).status, 200);

  // Any other membership blocks too — even plain staff elsewhere
  // (reset would impersonate them in that shop as well).
  await BusinessMember.create({
    businessId: staffOwnBusiness._id, userId: staff2Id, role: 'staff', status: 'active',
  });
  const blockedElsewhere = await request(`/api/businesses/staff/${staff2Id}/reset-password`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ password: takeoverPassword }),
  });
  assert.equal(blockedElsewhere.status, 403);
  assert.equal((await blockedElsewhere.json()).code, 'STAFF_PASSWORD_RESET_BLOCKED');

  // A platform role blocks as well, even with no other membership.
  await BusinessMember.deleteOne({ businessId: staffOwnBusiness._id, userId: staff2Id });
  await User.updateOne({ _id: staff2Id }, { $set: { platformRole: 'super_admin' } });
  try {
    const blockedPlatform = await request(`/api/businesses/staff/${staff2Id}/reset-password`, {
      method: 'POST', cookie: owner.cookie, headers,
      body: JSON.stringify({ password: takeoverPassword }),
    });
    assert.equal(blockedPlatform.status, 403);
    assert.equal((await blockedPlatform.json()).code, 'STAFF_PASSWORD_RESET_BLOCKED');
  } finally {
    await User.updateOne({ _id: staff2Id }, { $set: { platformRole: 'none' } });
  }

  // Back to single-membership staff: reset works again.
  const resetAgain = await request(`/api/businesses/staff/${staff2Id}/reset-password`, {
    method: 'POST', cookie: owner.cookie, headers,
    body: JSON.stringify({ password: staffPassword }),
  });
  assert.equal(resetAgain.status, 200);
  assert.equal((await signIn(staff2Email, staffPassword)).status, 200);

  // Leave the shared fixture as the removal test expects: only the
  // original staff member listed for this business.
  const removed2 = await request(`/api/businesses/members/${staff2Id}`, {
    method: 'DELETE', cookie: owner.cookie, headers,
  });
  assert.equal(removed2.status, 200);
});

test('owner removes staff membership; staff loses tenant access', async () => {
  const removed = await request(`/api/businesses/members/${staffId}`, {
    method: 'DELETE', cookie: owner.cookie, headers,
  });
  assert.equal(removed.status, 200);

  const blocked = await request('/api/sales', { cookie: staffCookie, headers });
  assert.equal(blocked.status, 403);

  const list = await request('/api/businesses/staff', { cookie: owner.cookie, headers });
  assert.equal((await list.json()).staff.length, 0);
});
