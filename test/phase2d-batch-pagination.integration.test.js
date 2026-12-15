import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import express from 'express';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Customer from '../src/modules/customer.model.js';
import Payment from '../src/modules/payment.model.js';
import Product from '../src/modules/product.model.js';
import Purchase from '../src/modules/purchase.model.js';
import Sale from '../src/modules/sale.model.js';
import Stock from '../src/modules/stock.model.js';
import Supplier from '../src/modules/supplier.model.js';
import SupplierPayment from '../src/modules/supplier-payment.model.js';
import User from '../src/modules/user.model.js';
import { toHttpError } from '../src/errors.js';
import { getCustomerDue, getCustomerDueBatch, listCustomers } from '../src/modules/customer.service.js';
import { getSupplierBalanceBatch, getSupplierBalanceSummary, listSuppliers } from '../src/modules/supplier.service.js';
import { listSales } from '../src/modules/sale.service.js';
import { getReport } from '../src/modules/report.service.js';
import { createCustomerRouter } from '../src/routes/customers.js';
import { createSupplierRouter } from '../src/routes/suppliers.js';
import { createReportRouter } from '../src/routes/reports.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';
import { seedTrialSubscription } from './support/trial-subscription.js';

/**
 * Phase 2D backend part A: batch endpoints + pagination support.
 *
 * - GET /api/customers/due/batch?ids=…  -> { dues: [CustomerDue…] }
 * - GET /api/suppliers/balance/batch?ids=… -> { balances: [SupplierBalance…] }
 *   Each entry must deep-equal the single-id endpoint payload (exact same
 *   fields/calculation), foreign/nonexistent ids are omitted, malformed or
 *   >200 ids are a 400. Route order: batch is registered before /:id.
 * - List pagination (customers/suppliers/current-stock report): page/limit/
 *   total/totalPages correct beyond page 1 at the frontend page size 50,
 *   limit capped at 200.
 * - Sale list + sales report rows carry customerName/customerPhone.
 */

let businessA; let businessB; let actorA; let actorB; let productA; let productB;
let server; let baseUrl; let currentActorId;
let seq = 0;
const uniq = (prefix) => `${prefix}-${Date.now()}-${seq += 1}`;
const json = (value) => JSON.parse(JSON.stringify(value));

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  businessA = await Business.create({ name: 'A', slug: uniq('p2d-a'), status: 'active' });
  businessB = await Business.create({ name: 'B', slug: uniq('p2d-b'), status: 'active' });
  actorA = await User.create({ name: 'A', email: `${uniq('p2d-a')}@example.test`, status: 'active' });
  actorB = await User.create({ name: 'B', email: `${uniq('p2d-b')}@example.test`, status: 'active' });
  await BusinessMember.create([
    { businessId: businessA._id, userId: actorA._id, role: 'owner', status: 'active' },
    { businessId: businessB._id, userId: actorB._id, role: 'owner', status: 'active' },
  ]);
  await seedTrialSubscription(businessA._id);
  await seedTrialSubscription(businessB._id);
  productA = await Product.create({ businessId: businessA._id, brand: 'p2dbrand', cylinderSizeKg: 12, purchasePrice: 100, sellingPrice: 200, status: 'active', kind: 'lpg_cylinder' });
  productB = await Product.create({ businessId: businessB._id, brand: 'p2dbrand', cylinderSizeKg: 12, purchasePrice: 100, sellingPrice: 200, status: 'active', kind: 'lpg_cylinder' });
  for (const M of [Customer, Sale, Payment, Supplier, Purchase, SupplierPayment, Stock, Product]) await M.syncIndexes();

  // Minimal HTTP harness: real routers + tenant/subscription guards, stub
  // session only (the actor switches via `currentActorId`, tests are serial).
  currentActorId = String(actorA._id);
  const auth = { api: { getSession: async () => ({ user: { id: currentActorId } }) } };
  const app = express();
  app.use(express.json());
  app.use('/api/customers', createCustomerRouter(auth));
  app.use('/api/suppliers', createSupplierRouter(auth));
  app.use('/api/reports', createReportRouter(auth));
  app.use((error, _req, res, _next) => {
    const { status, body } = toHttpError(error);
    return res.status(status).json(body);
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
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
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

const get = async (path, business = businessA) => {
  const res = await fetch(`${baseUrl}${path}`, { headers: { 'x-business-id': String(business._id) } });
  return { status: res.status, body: await res.json() };
};

// ---------- seed helpers (direct model rows; calculations are what matters) ----------
const makeCustomer = (business, name, openingDuePoisha = 0) =>
  Customer.create({ businessId: business._id, name, mobile: '01700000000', openingDuePoisha, status: 'active' });

const makeSale = (business, actor, product, customerId, total, paidAmount, status) => Sale.create({
  businessId: business._id,
  customerId: customerId ?? undefined,
  invoiceNumber: uniq('INV'),
  saleDate: new Date(),
  items: [{ productId: product._id, kind: 'lpg_cylinder', brand: 'p2dbrand', cylinderSizeKg: 12, quantity: 1, unitPrice: total, lineTotal: total }],
  subtotal: total, discount: 0, total, paidAmount, dueAmount: total - paidAmount, status,
  createdBy: actor._id, idempotencyKey: uniq('sale'),
});

const makeOpeningPayment = (business, actor, customerId, amount) => Payment.create({
  businessId: business._id, sourceType: 'opening_due', customerId, amount,
  method: 'cash', receivedBy: actor._id, idempotencyKey: uniq('opening'),
});

const makeSupplier = (business, name) => Supplier.create({ businessId: business._id, name, status: 'active' });

const makePurchase = (business, actor, product, supplierId, totalAmountPoisha, status = 'posted') => Purchase.create({
  businessId: business._id, supplierId, purchaseNumber: uniq('PUR'), purchasedAt: new Date(),
  items: [{ productId: product._id, kind: 'lpg_cylinder', quantity: 1, unitCostPoisha: totalAmountPoisha, sellingPricePoisha: totalAmountPoisha, lineTotalPoisha: totalAmountPoisha }],
  totalAmountPoisha, totalSellingPoisha: totalAmountPoisha,
  paymentStatus: 'unpaid', amountPaidPoisha: 0, amountDuePoisha: totalAmountPoisha, status,
  createdBy: actor._id, idempotencyKey: uniq('purchase'), requestHash: 'h',
});

const makeSupplierPayment = (business, actor, supplierId, sourceType, amountPoisha, type = 'payment') => SupplierPayment.create({
  businessId: business._id, supplierId, sourceType, type, amountPoisha,
  method: 'cash', timing: 'later', paidBy: actor._id, idempotencyKey: uniq('spay'), requestHash: 'h',
});

// ---------- customer batch due ----------
test('customer due batch deep-equals single due; foreign/nonexistent omitted; order + dedupe', async () => {
  const c1 = await makeCustomer(businessA, 'Batch Cust One', 100000);
  await makeSale(businessA, actorA, productA, c1._id, 50000, 20000, 'partially_paid');
  await makeSale(businessA, actorA, productA, c1._id, 30000, 30000, 'paid');
  // Cancelled sale: getCustomerDue counts ALL sales — batch must match exactly.
  await makeSale(businessA, actorA, productA, c1._id, 10000, 0, 'cancelled');
  await makeOpeningPayment(businessA, actorA, c1._id, 30000);

  const c2 = await makeCustomer(businessA, 'Batch Cust Two', 40000);
  await makeOpeningPayment(businessA, actorA, c2._id, 40000); // opening fully paid, no sales

  const c3 = await makeCustomer(businessA, 'Batch Cust Three'); // nothing at all

  const foreign = await makeCustomer(businessB, 'Foreign Cust', 99900);
  await makeSale(businessB, actorB, productB, foreign._id, 77700, 0, 'unpaid');
  const missing = new mongoose.Types.ObjectId();

  const ids = [c3._id, foreign._id, c1._id, missing, c2._id, c1._id].map(String).join(',');
  const { dues } = await getCustomerDueBatch({ businessId: businessA._id, ids });
  assert.deepEqual(dues.map((d) => String(d.customerId)), [c3, c1, c2].map((c) => String(c._id)));
  for (const due of dues) {
    const single = await getCustomerDue({ businessId: businessA._id, customerId: due.customerId });
    assert.deepEqual(json(due), json(single));
  }
  // Spot-check the arithmetic itself, not only batch==single.
  const d1 = dues.find((d) => String(d.customerId) === String(c1._id));
  assert.equal(d1.salesCount, 3);
  assert.equal(d1.salesWithDue, 2);
  assert.equal(d1.totalSoldPoisha, 90000);
  assert.equal(d1.totalPaidPoisha, 50000);
  assert.equal(d1.openingDueRemainingPoisha, 70000);
  assert.equal(d1.outstandingDuePoisha, 40000 + 70000);

  // Tenant isolation from the other side: B asking for A's customer gets [].
  assert.deepEqual((await getCustomerDueBatch({ businessId: businessB._id, ids: String(c1._id) })).dues, []);

  // HTTP: batch route is not captured by /:id, shape is { dues: [...] }.
  const res = await get(`/api/customers/due/batch?ids=${ids}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.dues.map((d) => d.customerId), [c3, c1, c2].map((c) => String(c._id)));
  assert.deepEqual(res.body.dues[1], json(await getCustomerDue({ businessId: businessA._id, customerId: c1._id })));

  // Single route still works; validation failures are typed 400s.
  const singleRes = await get(`/api/customers/${c1._id}/due`);
  assert.equal(singleRes.status, 200);
  assert.equal(singleRes.body.outstandingDuePoisha, d1.outstandingDuePoisha);
  for (const [path, code] of [
    ['/api/customers/due/batch', 'INVALID_IDS'],
    ['/api/customers/due/batch?ids=', 'INVALID_IDS'],
    ['/api/customers/due/batch?ids=not-an-id', 'INVALID_IDS'],
    [`/api/customers/due/batch?ids=${Array(201).fill(String(c1._id)).join(',')}`, 'TOO_MANY_IDS'],
  ]) {
    const bad = await get(path);
    assert.equal(bad.status, 400, path);
    assert.equal(bad.body.code, code, path);
  }
});

// ---------- supplier batch balance ----------
test('supplier balance batch deep-equals single balance; foreign omitted; streams separate', async () => {
  const s1 = await makeSupplier(businessA, 'Batch Supplier One');
  await makePurchase(businessA, actorA, productA, s1._id, 200000);
  await makePurchase(businessA, actorA, productA, s1._id, 50000);
  await makePurchase(businessA, actorA, productA, s1._id, 99900, 'draft'); // excluded, like single
  await makeSupplierPayment(businessA, actorA, s1._id, 'purchase', 120000);
  await makeSupplierPayment(businessA, actorA, s1._id, 'refill_batch', 30000);
  await makeSupplierPayment(businessA, actorA, s1._id, 'refill_batch', 10000);
  await makeSupplierPayment(businessA, actorA, s1._id, 'advance', 5000);
  await makeSupplierPayment(businessA, actorA, s1._id, 'purchase', 7000, 'refund'); // type!=payment excluded

  const s2 = await makeSupplier(businessA, 'Batch Supplier Two'); // empty
  const foreign = await makeSupplier(businessB, 'Foreign Supplier');
  await makePurchase(businessB, actorB, productB, foreign._id, 123400);
  const missing = new mongoose.Types.ObjectId();

  const ids = [foreign._id, s2._id, missing, s1._id, s1._id].map(String).join(',');
  const { balances } = await getSupplierBalanceBatch({ businessId: businessA._id, ids });
  assert.deepEqual(balances.map((b) => String(b.supplierId)), [s2, s1].map((s) => String(s._id)));
  for (const balance of balances) {
    const single = await getSupplierBalanceSummary({ businessId: businessA._id, supplierId: balance.supplierId });
    assert.deepEqual(json(balance), json(single));
  }
  const b1 = balances.find((b) => String(b.supplierId) === String(s1._id));
  assert.deepEqual(b1.purchase, { obligationsPoisha: 250000, paidPoisha: 120000, outstandingDuePoisha: 130000 });
  assert.equal(b1.refill.paidPoisha, 40000);
  assert.equal(b1.refill.paymentCount, 2);
  assert.equal(b1.totalSupplierPaymentsPoisha, 120000 + 40000 + 5000);
  assert.equal(b1.combined, false);

  assert.deepEqual((await getSupplierBalanceBatch({ businessId: businessB._id, ids: String(s1._id) })).balances, []);

  const res = await get(`/api/suppliers/balance/batch?ids=${ids}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.balances.map((b) => b.supplierId), [s2, s1].map((s) => String(s._id)));
  assert.deepEqual(res.body.balances[1], json(await getSupplierBalanceSummary({ businessId: businessA._id, supplierId: s1._id })));

  const singleRes = await get(`/api/suppliers/${s1._id}/balance`);
  assert.equal(singleRes.status, 200);
  assert.equal(singleRes.body.balance.purchase.outstandingDuePoisha, 130000);
  for (const [path, code] of [
    ['/api/suppliers/balance/batch', 'INVALID_IDS'],
    ['/api/suppliers/balance/batch?ids=nope', 'INVALID_IDS'],
    [`/api/suppliers/balance/batch?ids=${Array(201).fill(String(s1._id)).join(',')}`, 'TOO_MANY_IDS'],
  ]) {
    const bad = await get(path);
    assert.equal(bad.status, 400, path);
    assert.equal(bad.body.code, code, path);
  }
});

// ---------- pagination beyond page 1 ----------
test('customers/suppliers pagination: 55 rows, page size 50, page 2, limit cap 200', async () => {
  const pad = (n) => String(n).padStart(3, '0');
  await Customer.insertMany(Array.from({ length: 55 }, (_, i) => ({
    businessId: businessA._id, name: `PageCust ${pad(i + 1)}`, status: 'active', openingDuePoisha: 0,
  })));
  await Supplier.insertMany(Array.from({ length: 55 }, (_, i) => ({
    businessId: businessA._id, name: `PageSupp ${pad(i + 1)}`, status: 'active',
  })));

  const cPage1 = await listCustomers({ businessId: businessA._id, search: 'PageCust', page: 1, limit: 50 });
  assert.equal(cPage1.customers.length, 50);
  assert.deepEqual(
    { page: cPage1.page, limit: cPage1.limit, total: cPage1.total, totalPages: cPage1.totalPages },
    { page: 1, limit: 50, total: 55, totalPages: 2 },
  );
  const cPage2 = await listCustomers({ businessId: businessA._id, search: 'PageCust', page: 2, limit: 50 });
  assert.equal(cPage2.customers.length, 5);
  assert.equal(cPage2.page, 2);
  const page1Ids = new Set(cPage1.customers.map((c) => String(c._id)));
  assert.ok(cPage2.customers.every((c) => !page1Ids.has(String(c._id))));
  assert.equal(cPage2.customers[0].name, 'PageCust 051');

  // Limit above the cap clamps to 200 (and then one page holds all 55).
  const cCapped = await listCustomers({ businessId: businessA._id, search: 'PageCust', page: 1, limit: 500 });
  assert.equal(cCapped.limit, 200);
  assert.equal(cCapped.customers.length, 55);
  assert.equal(cCapped.totalPages, 1);

  const sPage2 = await listSuppliers({ businessId: businessA._id, search: 'PageSupp', page: 2, limit: 50 });
  assert.equal(sPage2.suppliers.length, 5);
  assert.deepEqual(
    { page: sPage2.page, limit: sPage2.limit, total: sPage2.total, totalPages: sPage2.totalPages },
    { page: 2, limit: 50, total: 55, totalPages: 2 },
  );
  const sCapped = await listSuppliers({ businessId: businessA._id, search: 'PageSupp', page: 1, limit: 999 });
  assert.equal(sCapped.limit, 200);
  assert.equal(sCapped.suppliers.length, 55);

  // Same through HTTP (frontend contract).
  const res = await get('/api/customers?search=PageCust&page=2&limit=50');
  assert.equal(res.status, 200);
  assert.equal(res.body.customers.length, 5);
  assert.deepEqual(
    { page: res.body.page, limit: res.body.limit, total: res.body.total, totalPages: res.body.totalPages },
    { page: 2, limit: 50, total: 55, totalPages: 2 },
  );
  const resS = await get('/api/suppliers?search=PageSupp&page=2&limit=50');
  assert.equal(resS.status, 200);
  assert.equal(resS.body.suppliers.length, 5);
  assert.equal(resS.body.total, 55);
  assert.equal(resS.body.totalPages, 2);
});

// ---------- current-stock report pagination ----------
test('current-stock report paginates items, totals span all rows, productName on page', async () => {
  const pad = (n) => String(n).padStart(3, '0');
  const products = await Product.insertMany(Array.from({ length: 55 }, (_, i) => ({
    businessId: businessA._id, brand: `pagebrand${pad(i + 1)}`, cylinderSizeKg: 12,
    purchasePrice: 100, sellingPrice: 200, status: 'active', kind: 'lpg_cylinder',
  })));
  await Stock.insertMany(products.map((p) => ({
    businessId: businessA._id, productId: p._id, warehouseId: null,
    fullQty: 1, emptyQty: 2, damagedQty: 0, rejectedQty: 0, newQty: 3, accessoryQty: 0,
  })));

  const page1 = await getReport({ businessId: businessA._id, type: 'current-stock', page: 1, limit: 50 });
  assert.equal(page1.items.length, 50);
  assert.deepEqual(
    { page: page1.page, limit: page1.limit, total: page1.total, totalPages: page1.totalPages },
    { page: 1, limit: 50, total: 55, totalPages: 2 },
  );
  assert.ok(page1.items.every((r) => typeof r.productName === 'string' && r.productName.length > 0));
  // Totals are over ALL 55 rows, not the page.
  assert.equal(page1.totals.fullQty, 55);
  assert.equal(page1.totals.emptyQty, 110);
  assert.equal(page1.totals.newQty, 165);
  assert.equal(page1.totals.cylinderQty, 55 + 110 + 165);

  const page2 = await getReport({ businessId: businessA._id, type: 'current-stock', page: 2, limit: 50 });
  assert.equal(page2.items.length, 5);
  assert.equal(page2.totals.fullQty, 55);
  const page1Ids = new Set(page1.items.map((r) => String(r._id)));
  assert.ok(page2.items.every((r) => !page1Ids.has(String(r._id))));

  const capped = await getReport({ businessId: businessA._id, type: 'current-stock', page: 1, limit: 500 });
  assert.equal(capped.limit, 200);
  assert.equal(capped.items.length, 55);

  const res = await get('/api/reports/current-stock?page=2&limit=50');
  assert.equal(res.status, 200);
  assert.equal(res.body.report.items.length, 5);
  assert.equal(res.body.report.total, 55);
  assert.equal(res.body.report.totalPages, 2);
  assert.equal(res.body.report.totals.fullQty, 55);
});

// ---------- customerName on sale rows ----------
test('sale list + sales report rows carry customerName (walk-in = null)', async () => {
  const named = await Customer.findOne({ businessId: businessA._id, name: 'Batch Cust One' }).lean();
  const walkIn = await makeSale(businessA, actorA, productA, null, 15000, 15000, 'paid');

  const sales = await listSales({ businessId: businessA._id });
  const namedRows = sales.filter((s) => String(s.customerId ?? '') === String(named._id));
  assert.ok(namedRows.length >= 1);
  assert.ok(namedRows.every((s) => s.customerName === 'Batch Cust One' && s.customerPhone === '01700000000'));
  const walkInRow = sales.find((s) => String(s._id) === String(walkIn._id));
  assert.equal(walkInRow.customerName, null);
  assert.equal(walkInRow.customerPhone, null);
  // Foreign tenant's sales never leak into the list.
  assert.ok(sales.every((s) => String(s.businessId) === String(businessA._id)));

  const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const report = await getReport({ businessId: businessA._id, type: 'sales', from, to, page: 1, limit: 2 });
  assert.equal(report.items.length, 2);
  assert.ok(report.total >= 2);
  assert.ok(report.items.every((r) => 'customerName' in r && 'customerPhone' in r));
  const all = await getReport({ businessId: businessA._id, type: 'sales', from, to, page: 1, limit: 200 });
  assert.ok(all.items.some((r) => r.customerName === 'Batch Cust One'));
  assert.ok(all.items.some((r) => r.customerName === null)); // walk-in
  // Totals span the full window regardless of page size.
  assert.equal(report.totals.count, all.totals.count);
  assert.equal(report.totals.totalPoisha, all.totals.totalPoisha);
});
