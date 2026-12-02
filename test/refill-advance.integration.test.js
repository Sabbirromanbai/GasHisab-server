import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import { createBetterAuth } from '../src/config/auth.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';
import { seedTrialSubscription } from './support/trial-subscription.js';

/**
 * HTTP-level plant ADVANCE payment test: a supplier payment with NO
 * batchId is a standalone advance (sourceType 'advance', timing must be
 * 'later', no receipt allowed). Advances join the refill stream in the
 * supplier account summary and are applied to charges oldest-first
 * (FIFO) after batch payments; any leftover stays as a visible advance
 * balance. Purchase-ledger payments never enter these numbers.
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
let SupplierPayment;

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  [User, Business, BusinessMember, Supplier, Product, Stock, SupplierPayment] = await Promise.all([
    import('../src/modules/user.model.js').then((m) => m.default),
    import('../src/modules/business.model.js').then((m) => m.default),
    import('../src/modules/business-member.model.js').then((m) => m.default),
    import('../src/modules/supplier.model.js').then((m) => m.default),
    import('../src/modules/product.model.js').then((m) => m.default),
    import('../src/modules/stock.model.js').then((m) => m.default),
    import('../src/modules/supplier-payment.model.js').then((m) => m.default),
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
  ]);
  await Stock.create([{ businessId: business._id, productId: products[0]._id, emptyQty: 20 }]);
  return { user, cookie, business, supplier, products, headers: { 'x-business-id': String(business._id) } };
};

const pay = (tenant, body) => request('/api/refills/payments', {
  method: 'POST', cookie: tenant.cookie, headers: tenant.headers, body: JSON.stringify(body),
});

const accountSummary = async (tenant) => {
  const res = await request(`/api/refills/suppliers/${tenant.supplier._id}/account`, {
    cookie: tenant.cookie, headers: tenant.headers,
  });
  assert.equal(res.status, 200);
  return (await res.json()).summary;
};

let tenantA;
let tenantB;
let advancePayment;
let batch1;

test('setup: two tenants with refill fixtures', async () => {
  tenantA = await makeTenant('adv-a');
  tenantB = await makeTenant('adv-b');
  assert.ok(tenantA.business._id);
  assert.ok(tenantB.business._id);
});

test('advance create: 201, sourceType advance, no batchId', async () => {
  const res = await pay(tenantA, {
    supplierId: String(tenantA.supplier._id),
    amountPoisha: 5000,
    method: 'bkash',
    timing: 'later',
    idempotencyKey: 'adv-1',
  });
  assert.equal(res.status, 201);
  advancePayment = (await res.json()).payment;
  assert.equal(advancePayment.sourceType, 'advance');
  assert.ok(!advancePayment.batchId, 'advance must not carry a batchId');
  assert.equal(advancePayment.amountPoisha, 5000);
  assert.equal(advancePayment.timing, 'later');
});

test('advance idempotent replay: same key + payload returns the same payment, no duplicate', async () => {
  const res = await pay(tenantA, {
    supplierId: String(tenantA.supplier._id),
    amountPoisha: 5000,
    method: 'bkash',
    timing: 'later',
    idempotencyKey: 'adv-1',
  });
  assert.equal(res.status, 201);
  const replay = (await res.json()).payment;
  assert.equal(String(replay._id), String(advancePayment._id));
  assert.equal(await SupplierPayment.countDocuments({ businessId: tenantA.business._id, sourceType: 'advance' }), 1);
});

test('advance validation: timing dispatch -> 400; receiptId without a batch -> 400', async () => {
  const badTiming = await pay(tenantA, {
    supplierId: String(tenantA.supplier._id),
    amountPoisha: 1000,
    method: 'cash',
    timing: 'dispatch',
    idempotencyKey: 'adv-bad-timing',
  });
  assert.equal(badTiming.status, 400);

  const badReceipt = await pay(tenantA, {
    supplierId: String(tenantA.supplier._id),
    receiptId: '64b64c2f4f4f4f4f4f4f4f4f',
    amountPoisha: 1000,
    method: 'cash',
    timing: 'later',
    idempotencyKey: 'adv-bad-receipt',
  });
  assert.equal(badReceipt.status, 400);
  assert.equal(await SupplierPayment.countDocuments({ businessId: tenantA.business._id }), 1);
});

test('FIFO summary: two batch charges, one batch payment + one advance -> exact applied/balance/due', async () => {
  // Rate 1000 per full cylinder for the 12kg product.
  const rate = await request('/api/refill-rates', {
    method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers,
    body: JSON.stringify({ supplierId: String(tenantA.supplier._id), productId: String(tenantA.products[0]._id), unitRatePoisha: 1000 }),
  });
  assert.equal(rate.status, 201);

  const dispatchAndReceive = async (dispatchNumber, qty) => {
    const dispatch = await request('/api/refill-batches', {
      method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers,
      body: JSON.stringify({
        supplierId: String(tenantA.supplier._id),
        dispatchNumber,
        items: [{ productId: String(tenantA.products[0]._id), quantity: qty }],
      }),
    });
    assert.equal(dispatch.status, 201);
    const batch = (await dispatch.json()).batch;
    const receipt = await request(`/api/refill-batches/${batch._id}/receipts`, {
      method: 'POST', cookie: tenantA.cookie, headers: tenantA.headers,
      body: JSON.stringify({
        idempotencyKey: `receipt-${dispatchNumber}`,
        items: [{ batchItemId: String(batch.items[0]._id), fullQty: qty }],
      }),
    });
    assert.equal(receipt.status, 201);
    return batch;
  };

  batch1 = await dispatchAndReceive('ADV-D1', 5); // charge 5000
  await dispatchAndReceive('ADV-D2', 3); // charge 3000

  const batchPay = await pay(tenantA, {
    supplierId: String(tenantA.supplier._id),
    batchId: String(batch1._id),
    amountPoisha: 4000,
    method: 'cash',
    timing: 'later',
    idempotencyKey: 'batch-pay-1',
  });
  assert.equal(batchPay.status, 201);
  assert.equal((await batchPay.json()).payment.sourceType, 'refill_batch');

  const summary = await accountSummary(tenantA);
  assert.equal(summary.refillChargesPoisha, 8000);
  assert.equal(summary.replacementChargesPoisha, 0);
  assert.equal(summary.totalChargesPoisha, 8000);
  assert.equal(summary.batchPaymentsPoisha, 4000);
  assert.equal(summary.advancePaymentsPoisha, 5000);
  assert.equal(summary.paymentsPoisha, 9000);
  // Advance settles what the batch payment did not: 8000 - 4000 = 4000.
  assert.equal(summary.advanceAppliedPoisha, 4000);
  // Leftover advance credit stays visible: 5000 - 4000.
  assert.equal(summary.advanceBalancePoisha, 1000);
  assert.equal(summary.duePoisha, 0);
  assert.equal(summary.balancePoisha, -1000);
});

test('batch detail: advance payments do NOT appear in a batch payment list', async () => {
  const res = await request(`/api/refill-batches/${batch1._id}`, {
    cookie: tenantA.cookie, headers: tenantA.headers,
  });
  assert.equal(res.status, 200);
  const { batch } = await res.json();
  assert.equal(batch.payments.length, 1);
  assert.equal(batch.payments[0].sourceType, 'refill_batch');
  assert.equal(batch.payments[0].amountPoisha, 4000);
});

test('advance larger than total charges: advanceBalance is the leftover, due is 0', async () => {
  const res = await pay(tenantB, {
    supplierId: String(tenantB.supplier._id),
    amountPoisha: 7000,
    method: 'nagad',
    timing: 'later',
    idempotencyKey: 'adv-b1',
  });
  assert.equal(res.status, 201);

  const summary = await accountSummary(tenantB);
  assert.equal(summary.totalChargesPoisha, 0);
  assert.equal(summary.advancePaymentsPoisha, 7000);
  assert.equal(summary.advanceAppliedPoisha, 0);
  assert.equal(summary.advanceBalancePoisha, 7000);
  assert.equal(summary.paymentsPoisha, 7000);
  assert.equal(summary.duePoisha, 0);
  assert.equal(summary.balancePoisha, -7000);
});

test('tenant isolation: foreign supplier advance fails; summaries never cross tenants', async () => {
  const foreign = await pay(tenantB, {
    supplierId: String(tenantA.supplier._id),
    amountPoisha: 1000,
    method: 'cash',
    timing: 'later',
    idempotencyKey: 'adv-foreign',
  });
  assert.equal(foreign.status, 404);

  const summaryB = await accountSummary(tenantB);
  assert.equal(summaryB.advancePaymentsPoisha, 7000, 'tenant B summary must not include tenant A advance');
  const summaryA = await accountSummary(tenantA);
  assert.equal(summaryA.advancePaymentsPoisha, 5000, 'tenant A summary must not include tenant B advance');
});
