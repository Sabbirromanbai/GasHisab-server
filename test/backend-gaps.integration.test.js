import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';
import { seedTrialSubscription } from './support/trial-subscription.js';

/**
 * HTTP-level tests for the backend gap closures:
 *  GAP 1 — refill reads: GET /api/refill-rates (list + filters),
 *          GET /api/refill-batches (list, pagination, totals),
 *          GET /api/refill-batches/:id (detail incl. receipts, issue
 *          resolutions, replacement receipts, payments).
 *  GAP 2 — PATCH /api/businesses/:id: owner-only profile update (name,
 *          contact, address); slug immutable; tenant mismatch is 404.
 * (GAP 3 — POST /api/refills/receipts/:receiptId/issues already exists and
 * is exercised by test/refill-routes.integration.test.js.)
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
let Supplier;
let Product;
let Stock;

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  [User, Business, BusinessMember, Supplier, Product, Stock] = await Promise.all([
    import('../src/modules/user.model.js').then((m) => m.default),
    import('../src/modules/business.model.js').then((m) => m.default),
    import('../src/modules/business-member.model.js').then((m) => m.default),
    import('../src/modules/supplier.model.js').then((m) => m.default),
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
    secret: randomBytes(32).toString('base64'),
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
  const supplier = await Supplier.create({
    businessId: business._id,
    name: unique('Plant'),
    brandAuthorizations: [{ brand: 'brand-a' }],
  });
  const products = await Product.create([
    { businessId: business._id, brand: 'brand-a', cylinderSizeKg: 12, purchasePrice: 1000, sellingPrice: 1400 },
    { businessId: business._id, brand: 'brand-a', cylinderSizeKg: 35, purchasePrice: 2000, sellingPrice: 2800 },
  ]);
  await Stock.create([
    { businessId: business._id, productId: products[0]._id, emptyQty: 10 },
    { businessId: business._id, productId: products[1]._id, emptyQty: 6 },
  ]);
  return { user, cookie, business, supplier, products, headers: { 'x-business-id': String(business._id) } };
};

let tenantA;
let tenantB;
let batchOne;
let batchTwo;
let receiptOne;

test('setup: two tenants; tenant A runs a full refill cycle over HTTP', async () => {
  tenantA = await makeTenant('gaps-a');
  tenantB = await makeTenant('gaps-b');
  const [small, large] = tenantA.products;
  const post = (path, body, tenant = tenantA) => request(path, {
    method: 'POST', cookie: tenant.cookie, headers: tenant.headers, body: JSON.stringify(body),
  });

  // Three rate versions: 12kg @1000 (2025-01), 35kg @2000 (2025-01), 12kg @1200 (2025-06).
  for (const [product, rate, from] of [
    [small, 1000, '2025-01-01T00:00:00.000Z'],
    [large, 2000, '2025-01-01T00:00:00.000Z'],
    [small, 1200, '2025-06-01T00:00:00.000Z'],
  ]) {
    const res = await post('/api/refill-rates', {
      supplierId: String(tenantA.supplier._id), productId: String(product._id), unitRatePoisha: rate, effectiveFrom: from,
    });
    assert.equal(res.status, 201);
  }

  // Batch D-1: 5 x 12kg out; partial receipt 2 full + 1 rejected (charge 2 x 1200).
  const dispatchOne = await post('/api/refill-batches', {
    supplierId: String(tenantA.supplier._id), dispatchNumber: 'D-1',
    items: [{ productId: String(small._id), quantity: 5 }],
  });
  assert.equal(dispatchOne.status, 201);
  batchOne = (await dispatchOne.json()).batch;
  assert.equal(batchOne.items[0].unitRatePoisha, 1200); // latest effective rate snapshot

  const receiptRes = await post(`/api/refill-batches/${batchOne._id}/receipts`, {
    idempotencyKey: 'gaps-receipt-1',
    items: [{ batchItemId: String(batchOne.items[0]._id), fullQty: 2, rejectedQty: 1 }],
  });
  assert.equal(receiptRes.status, 201);
  receiptOne = (await receiptRes.json()).receipt;
  assert.equal(receiptOne.items[0].chargePoisha, 2400);

  // Resolve the rejected cylinder as replace, then receive the replacement.
  const resolutionRes = await post(`/api/refills/receipts/${receiptOne._id}/issues`, {
    receiptItemId: String(receiptOne.items[0]._id), condition: 'rejected', quantity: 1,
    action: 'replace', idempotencyKey: 'gaps-issue-1',
  });
  assert.equal(resolutionRes.status, 201);
  const resolution = (await resolutionRes.json()).resolution;
  const replacementRes = await post(`/api/refills/issues/${resolution._id}/replacement-receipts`, {
    quantity: 1, chargePoisha: 300, idempotencyKey: 'gaps-replacement-1',
  });
  assert.equal(replacementRes.status, 201);

  // Pay the plant in full: 2400 refill charge + 300 replacement charge.
  const payRes = await post('/api/refills/payments', {
    supplierId: String(tenantA.supplier._id), batchId: String(batchOne._id),
    amountPoisha: 2700, method: 'cash', timing: 'later', idempotencyKey: 'gaps-payment-1',
  });
  assert.equal(payRes.status, 201);

  // Batch D-2: 3 x 35kg out, still fully open.
  const dispatchTwo = await post('/api/refill-batches', {
    supplierId: String(tenantA.supplier._id), dispatchNumber: 'D-2',
    items: [{ productId: String(large._id), quantity: 3 }],
  });
  assert.equal(dispatchTwo.status, 201);
  batchTwo = (await dispatchTwo.json()).batch;
});

// ---------- GAP 1: refill rates list ----------

test('GET /api/refill-rates lists versions newest-first and filters by product/supplier', async () => {
  const all = await request('/api/refill-rates', { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal(all.status, 200);
  const body = await all.json();
  assert.equal(body.total, 3);
  assert.equal(body.rates.length, 3);
  assert.equal(body.rates[0].unitRatePoisha, 1200); // 2025-06 version first
  assert.equal(body.page, 1);
  assert.equal(body.totalPages, 1);

  const [small, large] = tenantA.products;
  const byProduct = await request(`/api/refill-rates?productId=${small._id}`, { cookie: tenantA.cookie, headers: tenantA.headers });
  const byProductBody = await byProduct.json();
  assert.equal(byProductBody.total, 2);
  assert.ok(byProductBody.rates.every((r) => String(r.productId) === String(small._id)));

  const bySupplier = await request(`/api/refill-rates?supplierId=${tenantA.supplier._id}`, { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal((await bySupplier.json()).total, 3);

  const otherSupplier = await request(`/api/refill-rates?supplierId=${tenantB.supplier._id}`, { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal((await otherSupplier.json()).total, 0); // filter is still tenant-scoped

  const paged = await request('/api/refill-rates?limit=2&page=2', { cookie: tenantA.cookie, headers: tenantA.headers });
  const pagedBody = await paged.json();
  assert.equal(pagedBody.rates.length, 1);
  assert.equal(pagedBody.totalPages, 2);
  assert.ok(String(pagedBody.rates[0].productId) === String(large._id) || pagedBody.rates[0].unitRatePoisha === 1000);
});

test('GET /api/refill-rates rejects an invalid filter id with 400 and stays tenant-isolated', async () => {
  const bad = await request('/api/refill-rates?supplierId=not-an-id', { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal(bad.status, 400);

  const tenantBList = await request('/api/refill-rates', { cookie: tenantB.cookie, headers: tenantB.headers });
  assert.equal((await tenantBList.json()).total, 0); // B created no rates

  const crossHeader = await request('/api/refill-rates', { cookie: tenantB.cookie, headers: tenantA.headers });
  assert.equal(crossHeader.status, 403);
});

// ---------- GAP 1: refill batches list + detail ----------

test('GET /api/refill-batches lists newest first with totals, filters and pagination', async () => {
  const all = await request('/api/refill-batches', { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal(all.status, 200);
  const body = await all.json();
  assert.equal(body.total, 2);
  assert.equal(body.batches[0].dispatchNumber, 'D-2'); // newest first
  assert.equal(body.batches[0].status, 'dispatched');
  assert.deepEqual(body.batches[0].totals, { dispatchedQty: 3, receivedQty: 0, remainingQty: 3 });
  const first = body.batches[1];
  assert.equal(first.dispatchNumber, 'D-1');
  assert.equal(first.status, 'partially_received');
  assert.deepEqual(first.totals, { dispatchedQty: 5, receivedQty: 3, remainingQty: 2 });
  assert.equal(first.supplierName, tenantA.supplier.name);
  assert.equal(first.items[0].unitRatePoisha, 1200); // snapshot preserved

  const byStatus = await request('/api/refill-batches?status=dispatched', { cookie: tenantA.cookie, headers: tenantA.headers });
  const byStatusBody = await byStatus.json();
  assert.equal(byStatusBody.total, 1);
  assert.equal(byStatusBody.batches[0].dispatchNumber, 'D-2');

  const badStatus = await request('/api/refill-batches?status=bogus', { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal(badStatus.status, 400);

  const page1 = await request('/api/refill-batches?limit=1&page=1', { cookie: tenantA.cookie, headers: tenantA.headers });
  const page1Body = await page1.json();
  assert.equal(page1Body.batches.length, 1);
  assert.equal(page1Body.batches[0].dispatchNumber, 'D-2');
  assert.equal(page1Body.totalPages, 2);
  const page2 = await request('/api/refill-batches?limit=1&page=2', { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal((await page2.json()).batches[0].dispatchNumber, 'D-1');
});

test('GET /api/refill-batches/:id returns the full audit trail', async () => {
  const res = await request(`/api/refill-batches/${batchOne._id}`, { cookie: tenantA.cookie, headers: tenantA.headers });
  assert.equal(res.status, 200);
  const { batch } = await res.json();
  assert.equal(batch.dispatchNumber, 'D-1');
  assert.equal(batch.supplierName, tenantA.supplier.name);
  assert.deepEqual(batch.totals, { dispatchedQty: 5, receivedQty: 3, remainingQty: 2 });
  assert.equal(batch.receipts.length, 1);
  assert.equal(batch.receipts[0].items[0].chargePoisha, 2400);
  assert.equal(batch.issues.length, 1);
  assert.equal(batch.issues[0].action, 'replace');
  assert.equal(batch.replacementReceipts.length, 1);
  assert.equal(batch.replacementReceipts[0].chargePoisha, 300);
  assert.equal(batch.payments.length, 1);
  assert.equal(batch.payments[0].amountPoisha, 2700);
  assert.equal(batch.requestHash, undefined); // hidden field never leaks
});

test('refill batch reads are tenant-isolated and staff may read', async () => {
  const cross = await request(`/api/refill-batches/${batchOne._id}`, { cookie: tenantB.cookie, headers: tenantB.headers });
  assert.equal(cross.status, 404);

  const crossHeader = await request('/api/refill-batches', { cookie: tenantB.cookie, headers: tenantA.headers });
  assert.equal(crossHeader.status, 403);

  const ownList = await request('/api/refill-batches', { cookie: tenantB.cookie, headers: tenantB.headers });
  assert.equal((await ownList.json()).total, 0);

  const staff = await createAuthUser('gaps-staff');
  await BusinessMember.create({ businessId: tenantA.business._id, userId: staff.user._id, role: 'staff' });
  const staffList = await request('/api/refill-batches', { cookie: staff.cookie, headers: tenantA.headers });
  assert.equal(staffList.status, 200);
  assert.equal((await staffList.json()).total, 2);
  const staffDetail = await request(`/api/refill-batches/${batchOne._id}`, { cookie: staff.cookie, headers: tenantA.headers });
  assert.equal(staffDetail.status, 200);
});

test('unauthenticated refill reads return 401', async () => {
  assert.equal((await request('/api/refill-rates')).status, 401);
  assert.equal((await request('/api/refill-batches')).status, 401);
  assert.equal((await request(`/api/refill-batches/${batchOne._id}`)).status, 401);
});

// ---------- GAP 2: business profile PATCH ----------

let profileBusiness;
let profileOwner;

test('setup: owner creates a business with contact + address via POST /api/businesses', async () => {
  profileOwner = await createAuthUser('gaps-owner');
  const res = await request('/api/businesses', {
    method: 'POST',
    cookie: profileOwner.cookie,
    body: JSON.stringify({
      name: 'Profile Dealer',
      contact: { email: 'dealer@example.test', phone: '01700000000' },
      address: { addressLine1: '12 Plant Road', city: 'Chattogram', country: 'Bangladesh' },
    }),
  });
  assert.equal(res.status, 201);
  profileBusiness = (await res.json()).business;
  assert.equal(profileBusiness.slug, 'profile-dealer');
});

const patchProfile = (id, { cookie, headers, body }) => request(`/api/businesses/${id}`, {
  method: 'PATCH', cookie, headers, body: JSON.stringify(body),
});

test('PATCH /api/businesses/:id updates name, contact and address; slug + status are immutable', async () => {
  const headers = { 'x-business-id': String(profileBusiness._id) };
  const res = await patchProfile(profileBusiness._id, {
    cookie: profileOwner.cookie,
    headers,
    body: {
      name: 'Profile Dealer Ltd',
      slug: 'totally-different-slug',
      status: 'suspended',
      contact: { phone: '01811111111' },
      address: { city: 'Dhaka', postalCode: '1212' },
    },
  });
  assert.equal(res.status, 200);
  const { business } = await res.json();
  assert.equal(business.name, 'Profile Dealer Ltd');
  assert.equal(business.slug, 'profile-dealer'); // unchanged
  assert.equal(business.status, 'active'); // unchanged
  assert.equal(business.contact.phone, '01811111111'); // replaced
  assert.equal(business.contact.email, 'dealer@example.test'); // merged, preserved
  assert.equal(business.address.city, 'Dhaka');
  assert.equal(business.address.postalCode, '1212');
  assert.equal(business.address.addressLine1, '12 Plant Road'); // merged, preserved

  // An empty string clears a field.
  const cleared = await patchProfile(profileBusiness._id, {
    cookie: profileOwner.cookie, headers, body: { contact: { phone: '' } },
  });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).business.contact.phone, undefined);
});

test('PATCH /api/businesses/:id validation failures return 400', async () => {
  const headers = { 'x-business-id': String(profileBusiness._id) };
  const attempt = (body) => patchProfile(profileBusiness._id, { cookie: profileOwner.cookie, headers, body });
  assert.equal((await attempt({ name: '' })).status, 400);
  assert.equal((await attempt({ name: 'x'.repeat(121) })).status, 400);
  assert.equal((await attempt({ contact: { email: 'not-an-email' } })).status, 400);
  assert.equal((await attempt({})).status, 400); // nothing to update
  assert.equal((await attempt({ contact: 'a-string' })).status, 400);
});

test('PATCH /api/businesses/:id is owner-only and tenant-scoped', async () => {
  const headers = { 'x-business-id': String(profileBusiness._id) };

  // Admin and staff members of the same business cannot edit the profile.
  const admin = await createAuthUser('gaps-admin');
  await BusinessMember.create({ businessId: profileBusiness._id, userId: admin.user._id, role: 'admin' });
  const adminRes = await patchProfile(profileBusiness._id, {
    cookie: admin.cookie, headers, body: { name: 'Admin Rename' },
  });
  assert.equal(adminRes.status, 403);

  const staff = await createAuthUser('gaps-pstaff');
  await BusinessMember.create({ businessId: profileBusiness._id, userId: staff.user._id, role: 'staff' });
  const staffRes = await patchProfile(profileBusiness._id, {
    cookie: staff.cookie, headers, body: { name: 'Staff Rename' },
  });
  assert.equal(staffRes.status, 403);

  // Another tenant's owner targeting this business under their own header: 404.
  const crossRes = await patchProfile(profileBusiness._id, {
    cookie: tenantB.cookie, headers: tenantB.headers, body: { name: 'Cross Rename' },
  });
  assert.equal(crossRes.status, 404);

  // The rightful owner naming a different business than the header tenant: 404.
  const mismatch = await patchProfile(tenantB.business._id, {
    cookie: profileOwner.cookie, headers, body: { name: 'Mismatch Rename' },
  });
  assert.equal(mismatch.status, 404);

  // Unauthenticated: 401.
  const anon = await request(`/api/businesses/${profileBusiness._id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ name: 'Anon Rename' }),
  });
  assert.equal(anon.status, 401);

  // Nothing was renamed by any of the rejected attempts.
  const stored = await Business.findById(profileBusiness._id).lean();
  assert.equal(stored.name, 'Profile Dealer Ltd');
});
