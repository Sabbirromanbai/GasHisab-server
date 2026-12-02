import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';
import { seedTrialSubscription } from './support/trial-subscription.js';

/**
 * HTTP-level refill routes test: the core LPG refill workflow through the
 * real Express app — POST /api/refill-rates, POST /api/refill-batches
 * (dispatch empties), POST /api/refill-batches/:id/receipts (receive filled;
 * plant charge on FULL received only), issue resolution + replacement
 * receipt, supplier payment, and GET /api/refills/suppliers/:id/account.
 * Tenant isolation, role gates, and validation errors included.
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

// A tenant with an authorized plant supplier, two brand-a products and
// empty-cylinder stock ready to dispatch (10 x 12kg, 6 x 35kg).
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
let batch;
let firstReceipt;

test('setup: two tenants with refill fixtures', async () => {
  tenantA = await makeTenant('refill-a');
  tenantB = await makeTenant('refill-b');
  assert.ok(tenantA.business._id);
  assert.ok(tenantB.business._id);
});

test('unauthenticated refill requests return 401', async () => {
  const rate = await request('/api/refill-rates', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(rate.status, 401);
  const dispatch = await request('/api/refill-batches', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(dispatch.status, 401);
  const account = await request(`/api/refills/suppliers/${tenantA.supplier._id}/account`);
  assert.equal(account.status, 401);
});

test('missing X-Business-Id returns 400', async () => {
  const res = await request('/api/refill-rates', {
    method: 'POST',
    cookie: tenantA.cookie,
    body: JSON.stringify({ supplierId: String(tenantA.supplier._id), productId: String(tenantA.products[0]._id), unitRatePoisha: 1000 }),
  });
  assert.equal(res.status, 400);
});

test('POST /api/refill-rates creates rate versions with product snapshots', async () => {
  const [small, large] = tenantA.products;
  const smallRate = await request('/api/refill-rates', {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({ supplierId: String(tenantA.supplier._id), productId: String(small._id), unitRatePoisha: 1000 }),
  });
  assert.equal(smallRate.status, 201);
  const smallBody = await smallRate.json();
  assert.equal(smallBody.rate.unitRatePoisha, 1000);
  assert.equal(smallBody.rate.brand, 'brand-a');
  assert.equal(smallBody.rate.cylinderSizeKg, 12);

  const largeRate = await request('/api/refill-rates', {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({ supplierId: String(tenantA.supplier._id), productId: String(large._id), unitRatePoisha: 2000 }),
  });
  assert.equal(largeRate.status, 201);
});

test('POST /api/refill-rates rejects a negative rate with 400', async () => {
  const res = await request('/api/refill-rates', {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({ supplierId: String(tenantA.supplier._id), productId: String(tenantA.products[0]._id), unitRatePoisha: -1 }),
  });
  assert.equal(res.status, 400);
});

test('POST /api/refill-batches dispatches empties and snapshots rates', async () => {
  const [small, large] = tenantA.products;
  const res = await request('/api/refill-batches', {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      supplierId: String(tenantA.supplier._id),
      dispatchNumber: 'D-1',
      items: [
        { productId: String(small._id), quantity: 5 },
        { productId: String(large._id), quantity: 3 },
      ],
    }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  batch = body.batch;
  assert.equal(batch.status, 'dispatched');
  assert.equal(batch.brand, 'brand-a');
  assert.deepEqual(batch.items.map((item) => item.unitRatePoisha), [1000, 2000]);

  // Empty stock left the godown: 10-5 and 6-3.
  const smallStock = await Stock.findOne({ businessId: tenantA.business._id, productId: small._id }).lean();
  const largeStock = await Stock.findOne({ businessId: tenantA.business._id, productId: large._id }).lean();
  assert.equal(smallStock.emptyQty, 5);
  assert.equal(largeStock.emptyQty, 3);

  // Idempotent retry with the same dispatch number returns the same batch.
  const retry = await request('/api/refill-batches', {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      supplierId: String(tenantA.supplier._id),
      dispatchNumber: 'D-1',
      items: [
        { productId: String(small._id), quantity: 5 },
        { productId: String(large._id), quantity: 3 },
      ],
    }),
  });
  assert.equal(retry.status, 201);
  assert.equal((await retry.json()).batch._id, batch._id);
});

test('dispatch beyond empty stock returns 409', async () => {
  const res = await request('/api/refill-batches', {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      supplierId: String(tenantA.supplier._id),
      dispatchNumber: 'D-TOO-MANY',
      items: [{ productId: String(tenantA.products[0]._id), quantity: 99 }],
    }),
  });
  assert.equal(res.status, 409);
});

test('partial receipt charges only FULL cylinders received', async () => {
  const res = await request(`/api/refill-batches/${batch._id}/receipts`, {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      idempotencyKey: 'receipt-1',
      items: [
        { batchItemId: String(batch.items[0]._id), fullQty: 2, rejectedQty: 1 },
        { batchItemId: String(batch.items[1]._id), fullQty: 1, damagedQty: 1 },
      ],
    }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  firstReceipt = body.receipt;
  // Charge = full received x snapshotted rate: 2x1000 and 1x2000.
  assert.deepEqual(firstReceipt.items.map((item) => item.chargePoisha), [2000, 2000]);

  const account = await request(`/api/refills/suppliers/${tenantA.supplier._id}/account`, {
    cookie: tenantA.cookie,
    headers: tenantA.headers,
  });
  assert.equal(account.status, 200);
  const { summary } = await account.json();
  assert.equal(summary.refillChargesPoisha, 4000);
  assert.equal(summary.balancePoisha, 4000);
});

test('receipt without an idempotency key returns 400', async () => {
  const res = await request(`/api/refill-batches/${batch._id}/receipts`, {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({ items: [{ batchItemId: String(batch.items[0]._id), fullQty: 1 }] }),
  });
  assert.equal(res.status, 400);
});

test('completing the receipt closes the batch; further receipts return 404', async () => {
  const res = await request(`/api/refill-batches/${batch._id}/receipts`, {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      idempotencyKey: 'receipt-2',
      items: [
        { batchItemId: String(batch.items[0]._id), fullQty: 2 },
        { batchItemId: String(batch.items[1]._id), fullQty: 1 },
      ],
    }),
  });
  assert.equal(res.status, 201);

  const over = await request(`/api/refill-batches/${batch._id}/receipts`, {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      idempotencyKey: 'receipt-3',
      items: [{ batchItemId: String(batch.items[0]._id), fullQty: 1 }],
    }),
  });
  assert.equal(over.status, 404);
});

test('over-receiving against an open batch returns 409', async () => {
  const dispatch = await request('/api/refill-batches', {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      supplierId: String(tenantA.supplier._id),
      dispatchNumber: 'D-2',
      items: [{ productId: String(tenantA.products[0]._id), quantity: 2 }],
    }),
  });
  assert.equal(dispatch.status, 201);
  const openBatch = (await dispatch.json()).batch;

  const res = await request(`/api/refill-batches/${openBatch._id}/receipts`, {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      idempotencyKey: 'receipt-over',
      items: [{ batchItemId: String(openBatch.items[0]._id), fullQty: 3 }],
    }),
  });
  assert.equal(res.status, 409);
});

test('issue resolution + replacement receipt flow over HTTP', async () => {
  const rejectedItem = firstReceipt.items[0];
  const resolutionRes = await request(`/api/refills/receipts/${firstReceipt._id}/issues`, {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      receiptItemId: String(rejectedItem._id),
      condition: 'rejected',
      quantity: 1,
      action: 'replace',
      idempotencyKey: 'issue-1',
    }),
  });
  assert.equal(resolutionRes.status, 201);
  const resolution = (await resolutionRes.json()).resolution;

  const replacementRes = await request(`/api/refills/issues/${resolution._id}/replacement-receipts`, {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({ quantity: 1, chargePoisha: 300, idempotencyKey: 'replacement-1' }),
  });
  assert.equal(replacementRes.status, 201);

  const stock = await Stock.findOne({ businessId: tenantA.business._id, productId: tenantA.products[0]._id }).lean();
  assert.equal(stock.rejectedQty, 0);
});

test('supplier payment settles the refill account to zero', async () => {
  const pay = await request('/api/refills/payments', {
    method: 'POST',
    cookie: tenantA.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({
      supplierId: String(tenantA.supplier._id),
      batchId: String(batch._id),
      amountPoisha: 8300,
      method: 'cash',
      timing: 'later',
      idempotencyKey: 'payment-1',
    }),
  });
  assert.equal(pay.status, 201);

  const account = await request(`/api/refills/suppliers/${tenantA.supplier._id}/account`, {
    cookie: tenantA.cookie,
    headers: tenantA.headers,
  });
  const { summary } = await account.json();
  assert.equal(summary.refillChargesPoisha, 8000);
  assert.equal(summary.replacementChargesPoisha, 300);
  assert.equal(summary.paymentsPoisha, 8300);
  assert.equal(summary.balancePoisha, 0);
});

test('tenant isolation: another business is denied and cannot see across', async () => {
  // Tenant B's session presenting tenant A's business id -> middleware 403.
  const crossHeader = await request('/api/refill-rates', {
    method: 'POST',
    cookie: tenantB.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({ supplierId: String(tenantA.supplier._id), productId: String(tenantA.products[0]._id), unitRatePoisha: 1000 }),
  });
  assert.equal(crossHeader.status, 403);

  // Tenant B under its own header referencing tenant A's batch -> 404.
  const crossBatch = await request(`/api/refill-batches/${batch._id}/receipts`, {
    method: 'POST',
    cookie: tenantB.cookie,
    headers: tenantB.headers,
    body: JSON.stringify({
      idempotencyKey: 'cross-tenant-receipt',
      items: [{ batchItemId: String(batch.items[0]._id), fullQty: 1 }],
    }),
  });
  assert.equal(crossBatch.status, 404);

  // Tenant B referencing tenant A's supplier for a rate -> 404.
  const crossSupplier = await request('/api/refill-rates', {
    method: 'POST',
    cookie: tenantB.cookie,
    headers: tenantB.headers,
    body: JSON.stringify({ supplierId: String(tenantA.supplier._id), productId: String(tenantB.products[0]._id), unitRatePoisha: 1000 }),
  });
  assert.equal(crossSupplier.status, 404);
});

test('staff members may read the account but may not write', async () => {
  const staff = await createAuthUser('refill-staff');
  await BusinessMember.create({ businessId: tenantA.business._id, userId: staff.user._id, role: 'staff' });

  const read = await request(`/api/refills/suppliers/${tenantA.supplier._id}/account`, {
    cookie: staff.cookie,
    headers: tenantA.headers,
  });
  assert.equal(read.status, 200);

  const write = await request('/api/refill-rates', {
    method: 'POST',
    cookie: staff.cookie,
    headers: tenantA.headers,
    body: JSON.stringify({ supplierId: String(tenantA.supplier._id), productId: String(tenantA.products[0]._id), unitRatePoisha: 1000 }),
  });
  assert.equal(write.status, 403);
});
