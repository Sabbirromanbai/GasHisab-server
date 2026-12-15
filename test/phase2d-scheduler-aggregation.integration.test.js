import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import Business from '../src/modules/business.model.js';
import Customer from '../src/modules/customer.model.js';
import Expense from '../src/modules/expense.model.js';
import ExpenseCategory from '../src/modules/expense-category.model.js';
import Notification from '../src/modules/notification.model.js';
import Payment from '../src/modules/payment.model.js';
import Product from '../src/modules/product.model.js';
import Purchase from '../src/modules/purchase.model.js';
import RefillBatch from '../src/modules/refill-batch.model.js';
import RefillReceipt from '../src/modules/refill-receipt.model.js';
import RefillReplacementReceipt from '../src/modules/refill-replacement-receipt.model.js';
import Sale from '../src/modules/sale.model.js';
import SchedulerLease from '../src/modules/scheduler-lease.model.js';
import Stock from '../src/modules/stock.model.js';
import StockMovement from '../src/modules/stock-movement.model.js';
import Subscription from '../src/modules/subscription.model.js';
import Supplier from '../src/modules/supplier.model.js';
import SupplierPayment from '../src/modules/supplier-payment.model.js';
import User from '../src/modules/user.model.js';
import {
  acquireSchedulerLease, checkDueReminders, generateDailyReport, generateMonthlyReport,
  releaseSchedulerLease, runAllAutomations,
} from '../src/modules/automation.service.js';
import { getDashboard, getReport } from '../src/modules/report.service.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * Phase 2D Part B: aggregation-backed dashboard/reports (exact totals,
 * tenant isolation, bounded pages), scheduler overlap prevention
 * (in-process guard + DB lease), and tenant failure isolation.
 *
 * Fixed clock: 2026-12-14 12:00 Asia/Dhaka. December is the dashboard
 * month; November rows prove all-time dues vs month windows.
 */
const now = new Date('2026-12-14T06:00:00.000Z');
const today = new Date('2026-12-14T03:00:00.000Z');
const decEarly = new Date('2026-12-02T03:00:00.000Z');
const nov = new Date('2026-11-10T03:00:00.000Z');
let seq = 0;
const key = (label) => `p2d-${label}-${++seq}`;

let businessA; let businessB; let actor; let cust1; let cust2;
let supplier1; let supplier2; let supplier3; let cylProduct; let accProduct;

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  const stamp = Date.now();
  businessA = await Business.create({ name: 'P2D A', slug: `p2d-a-${stamp}`, status: 'active' });
  businessB = await Business.create({ name: 'P2D B', slug: `p2d-b-${stamp}`, status: 'active' });
  actor = await User.create({ name: 'P2D Owner', email: `p2d-${stamp}@example.test`, status: 'active' });
  cust1 = await Customer.create({ businessId: businessA._id, name: 'Cust One', mobile: '01712345678', status: 'active', openingDuePoisha: 10000 });
  cust2 = await Customer.create({ businessId: businessA._id, name: 'Cust Two', mobile: '01812345678', status: 'active' });
  supplier1 = await Supplier.create({ businessId: businessA._id, name: 'Plant One', status: 'active' });
  supplier2 = await Supplier.create({ businessId: businessA._id, name: 'Opening Only', status: 'active' });
  supplier3 = await Supplier.create({ businessId: businessA._id, name: 'Replacement Only', status: 'active' });
  cylProduct = await Product.create({
    businessId: businessA._id, kind: 'lpg_cylinder', brand: 'p2d', cylinderSizeKg: 12,
    purchasePrice: 40000, sellingPrice: 50000, status: 'active',
  });
  accProduct = await Product.create({
    businessId: businessA._id, kind: 'accessory', nameEn: 'Regulator',
    purchasePrice: 600, sellingPrice: 1000, status: 'active',
  });
  for (const Model of [Business, Customer, Sale, Payment, Purchase, SupplierPayment, Stock,
    StockMovement, RefillBatch, RefillReceipt, RefillReplacementReceipt, Expense, Notification,
    Subscription, SchedulerLease]) {
    await Model.syncIndexes();
  }

  const cylItem = (quantity, unitPrice = 50000) => ({
    productId: cylProduct._id, kind: 'lpg_cylinder', brand: 'p2d', cylinderSizeKg: 12,
    quantity, unitPrice, lineTotal: quantity * unitPrice,
  });
  const accItem = (quantity, unitPrice = 1000) => ({
    productId: accProduct._id, kind: 'accessory', name: 'Regulator',
    quantity, unitPrice, lineTotal: quantity * unitPrice,
  });
  const makeSale = (over) => Sale.create({
    businessId: businessA._id, invoiceNumber: key('inv'), saleDate: today,
    items: [cylItem(1)], subtotal: 50000, discount: 0, total: 50000,
    paidAmount: 0, dueAmount: 50000, status: 'unpaid', createdBy: actor._id, ...over,
  });

  // S1 today: 2 cylinders + 3 accessories, due 60000 (cust1).
  const sale1 = await makeSale({
    customerId: cust1._id, items: [cylItem(2), accItem(3)], subtotal: 103000, total: 103000,
    paidAmount: 43000, dueAmount: 60000, status: 'partially_paid',
  });
  // S2 November: due 30000 (cust2) — all-time due, not today/month sales.
  const sale2 = await makeSale({
    customerId: cust2._id, saleDate: nov, paidAmount: 20000, dueAmount: 30000, status: 'partially_paid',
  });
  // Cancelled today: excluded everywhere.
  await makeSale({ customerId: cust1._id, status: 'cancelled' });
  // Walk-in December accessory sale, due 2000, no customer.
  await makeSale({
    saleDate: decEarly, items: [accItem(1, 2000)], subtotal: 2000, total: 2000, dueAmount: 2000,
  });
  // Tenant B sale: must never leak into A's numbers.
  await Sale.create({
    businessId: businessB._id, invoiceNumber: key('inv-b'), saleDate: today,
    items: [{ ...cylItem(1, 70000), productId: cylProduct._id }],
    subtotal: 70000, discount: 0, total: 70000, paidAmount: 70000, dueAmount: 0,
    status: 'paid', createdBy: actor._id,
  });

  const pay = (over) => Payment.create({
    businessId: businessA._id, method: 'cash', receivedBy: actor._id, ...over,
  });
  await pay({ saleId: sale1._id, customerId: cust1._id, amount: 43000, paidAt: decEarly }); // month income
  await pay({ saleId: sale2._id, customerId: cust2._id, amount: 20000, paidAt: nov }); // not month
  await pay({ sourceType: 'opening_due', customerId: cust1._id, amount: 4000, paidAt: nov }); // opening 10000 -> 6000 left
  // Legacy row: no paidAt, createdAt in December -> month income via fallback.
  const legacy = await pay({ saleId: sale1._id, customerId: cust1._id, amount: 1000, paidAt: decEarly });
  await Payment.collection.updateOne({ _id: legacy._id }, { $unset: { paidAt: '' }, $set: { createdAt: decEarly } });

  const purchase = await Purchase.create({
    businessId: businessA._id, supplierId: supplier1._id, purchasedAt: decEarly,
    items: [{ productId: cylProduct._id, kind: 'lpg_cylinder', quantity: 3, unitCostPoisha: 10000, sellingPricePoisha: 15000, lineTotalPoisha: 30000 }],
    totalAmountPoisha: 30000, totalSellingPoisha: 45000, paymentStatus: 'partially_paid',
    amountPaidPoisha: 10000, amountDuePoisha: 20000, status: 'posted', createdBy: actor._id,
    idempotencyKey: key('pur'), requestHash: 'h',
  });
  // Draft purchase: excluded from obligations and the purchases report.
  await Purchase.create({
    businessId: businessA._id, supplierId: supplier1._id, purchasedAt: decEarly,
    items: [{ productId: cylProduct._id, kind: 'lpg_cylinder', quantity: 1, unitCostPoisha: 999000, sellingPricePoisha: 999000, lineTotalPoisha: 999000 }],
    totalAmountPoisha: 999000, totalSellingPoisha: 999000, paymentStatus: 'unpaid',
    amountPaidPoisha: 0, amountDuePoisha: 999000, status: 'draft', createdBy: actor._id,
    idempotencyKey: key('pur-draft'), requestHash: 'h',
  });

  const batch = await RefillBatch.create({
    businessId: businessA._id, supplierId: supplier1._id, dispatchNumber: key('dispatch'), requestHash: 'h',
    brand: 'p2d', dispatchedAt: today,
    items: [{ productId: cylProduct._id, brand: 'p2d', cylinderSizeKg: 12, dispatchedQty: 7, receivedQty: 7, rateId: new mongoose.Types.ObjectId(), unitRatePoisha: 2000 }],
    status: 'received', createdBy: actor._id,
  });
  await RefillReceipt.create({
    businessId: businessA._id, supplierId: supplier1._id, batchId: batch._id,
    idempotencyKey: key('rcpt'), requestHash: 'h', receivedAt: today,
    items: [{ batchItemId: batch.items[0]._id, productId: cylProduct._id, brand: 'p2d', cylinderSizeKg: 12, fullQty: 5, rejectedQty: 1, damagedQty: 1, unitRatePoisha: 2000, chargePoisha: 10000 }],
    receivedBy: actor._id,
  });
  const replacement = (supplierId, chargePoisha) => RefillReplacementReceipt.create({
    businessId: businessA._id, supplierId, batchId: batch._id,
    resolutionId: new mongoose.Types.ObjectId(), productId: cylProduct._id,
    condition: 'rejected', quantity: 1, chargePoisha,
    idempotencyKey: key('repl'), requestHash: 'h', receivedAt: today, receivedBy: actor._id,
  });
  await replacement(supplier1._id, 2000);
  await replacement(supplier3._id, 3000); // replacement-only supplier: totals yes, group no

  const supplierPay = (over) => SupplierPayment.create({
    businessId: businessA._id, type: 'payment', timing: 'later', method: 'cash',
    paidBy: actor._id, idempotencyKey: key('spay'), requestHash: 'h', ...over,
  });
  await supplierPay({ supplierId: supplier1._id, sourceType: 'purchase', sourceId: purchase._id, purchaseId: purchase._id, amountPoisha: 10000, paidAt: decEarly });
  await supplierPay({ supplierId: supplier1._id, sourceType: 'refill_batch', sourceId: batch._id, batchId: batch._id, amountPoisha: 4000, paidAt: nov });
  const legacyAdvance = await supplierPay({ supplierId: supplier1._id, sourceType: 'advance', amountPoisha: 1000, paidAt: decEarly });
  await SupplierPayment.collection.updateOne({ _id: legacyAdvance._id }, { $unset: { paidAt: '' }, $set: { createdAt: decEarly } });
  await supplierPay({ supplierId: supplier2._id, sourceType: 'opening_balance', amountPoisha: 7000, paidAt: decEarly });
  await supplierPay({ supplierId: supplier1._id, sourceType: 'purchase', type: 'refund', amountPoisha: 5000, paidAt: decEarly }); // excluded

  await Stock.create({ businessId: businessA._id, productId: cylProduct._id, warehouseId: null, fullQty: 10, emptyQty: 4, damagedQty: 1, rejectedQty: 2, newQty: 7, accessoryQty: 0 });
  await Stock.create({ businessId: businessA._id, productId: accProduct._id, warehouseId: null, fullQty: 0, emptyQty: 0, damagedQty: 0, rejectedQty: 0, newQty: 0, accessoryQty: 9 });

  const category = await ExpenseCategory.create({
    businessId: businessA._id, name: 'Transport', nameKey: 'transport', status: 'active', createdBy: actor._id,
  });
  const expense = (over) => Expense.create({
    businessId: businessA._id, expenseNumber: key('exp'), categoryId: category._id,
    category: 'Transport', method: 'cash', status: 'posted', createdBy: actor._id, ...over,
  });
  await expense({ amountPoisha: 5000, expenseDate: decEarly });
  await expense({ amountPoisha: 1500, expenseDate: today });
  await expense({ amountPoisha: 9000, expenseDate: nov });
  await expense({ amountPoisha: 7000, expenseDate: decEarly, status: 'voided' }); // excluded

  const movement = async (over) => {
    const row = await StockMovement.create({
      businessId: businessA._id, productId: cylProduct._id, warehouseId: null,
      movementType: 'adjustment', createdBy: actor._id, ...over,
    });
    await StockMovement.collection.updateOne({ _id: row._id }, { $set: { createdAt: decEarly } });
  };
  await movement({ quantity: 3, stockBucket: 'new', direction: 'in' });
  await movement({ quantity: 2, stockBucket: 'full', direction: 'out' });
  await movement({ productId: accProduct._id, quantity: 4, stockBucket: 'accessory', direction: 'in' });
  await movement({ productId: accProduct._id, quantity: 1, stockBucket: 'accessory', direction: 'out' });
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    const db = mongoose.connection.db;
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

test('dashboard aggregation: exact totals, streams separate, effective-date fallback', async () => {
  const dash = await getDashboard({ businessId: businessA._id, now });
  assert.deepEqual(dash.today.sales, {
    count: 1, quantity: 2, cylinderQuantity: 2, accessoryQuantity: 3,
    totalPoisha: 103000, paidPoisha: 43000, duePoisha: 60000,
  });
  assert.equal(dash.today.refill.receiptCount, 1);
  assert.equal(dash.today.refill.cylindersReceived, 7);
  assert.equal(dash.today.refill.chargePoisha, 10000);
  assert.equal(dash.today.refill.dispatchedBatchCount, 1);
  assert.equal(dash.today.refill.dispatchedQty, 7);
  // 60000 + 30000 + 2000 sale due + 6000 opening remaining; cancelled excluded.
  assert.equal(dash.customerDue.outstandingDuePoisha, 98000);
  assert.equal(dash.customerDue.openingDueRemainingPoisha, 6000);
  assert.equal(dash.customerDue.salesWithDue, 3);
  assert.equal(dash.customerDue.customersWithDue, 2);
  assert.deepEqual(dash.supplierDue, {
    purchaseDuePoisha: 20000, purchaseObligationsPoisha: 30000, purchasePaidPoisha: 10000,
    // charges 10000 receipt + 2000 + 3000 replacements; paid 4000 + 1000 advance.
    refillCreditPoisha: 10000, refillChargesPoisha: 15000, refillPaidPoisha: 5000, combined: false,
  });
  assert.deepEqual(dash.stock, {
    fullQty: 10, emptyQty: 4, damagedQty: 1, rejectedQty: 2, newQty: 7, accessoryQty: 9, cylinderQty: 24,
  });
  assert.equal(dash.month.incomePoisha, 44000); // 43000 paidAt + 1000 createdAt fallback
  assert.equal(dash.month.outflowPoisha, 18000); // 10000 + 1000 advance + 7000 opening_balance; refund excluded
  assert.equal(dash.month.expensePoisha, 6500); // 5000 + 1500; voided/November excluded
  assert.equal(dash.month.netPoisha, 19500);

  const dashB = await getDashboard({ businessId: businessB._id, now });
  assert.equal(dashB.today.sales.totalPoisha, 70000);
  assert.equal(dashB.customerDue.outstandingDuePoisha, 0);
  assert.equal(dashB.supplierDue.purchaseDuePoisha, 0);
  assert.equal(dashB.month.incomePoisha, 0);
});

test('reports aggregation: bounded page, full-range totals, due groupings preserved', async () => {
  const from = '2026-12-01'; const to = '2026-12-31';

  const sales = await getReport({ businessId: businessA._id, type: 'sales', from, to, page: 1, limit: 1 });
  assert.equal(sales.total, 2);
  assert.equal(sales.items.length, 1); // page is bounded...
  assert.deepEqual(sales.totals, { // ...but totals cover the whole range
    count: 2, quantity: 6, cylinderQuantity: 2, accessoryQuantity: 4,
    totalPoisha: 105000, paidPoisha: 43000, duePoisha: 62000,
  });

  const purchases = await getReport({ businessId: businessA._id, type: 'purchases', from, to });
  assert.deepEqual(purchases.totals, {
    count: 1, cylinderQuantity: 3, accessoryQuantity: 0,
    totalAmountPoisha: 30000, paidPoisha: 10000, duePoisha: 20000,
  });

  const refills = await getReport({ businessId: businessA._id, type: 'refills', from, to });
  assert.deepEqual(refills.totals, {
    receiptCount: 1, fullQty: 5, rejectedQty: 1, damagedQty: 1, cylindersReceived: 7, chargePoisha: 10000,
  });

  const expenses = await getReport({ businessId: businessA._id, type: 'expenses', from, to });
  assert.equal(expenses.totals.count, 2);
  assert.equal(expenses.totals.totalAmountPoisha, 6500);
  assert.deepEqual(expenses.totals.byCategory, [{ category: 'Transport', count: 2, amountPoisha: 6500 }]);

  const customerDue = await getReport({ businessId: businessA._id, type: 'customer-due' });
  assert.equal(customerDue.totals.customersWithDue, 3); // cust1, cust2, walk-in
  assert.equal(customerDue.totals.outstandingDuePoisha, 98000);
  assert.equal(customerDue.totals.openingDueRemainingPoisha, 6000);
  const cust1Group = customerDue.items.find((g) => String(g.customerId) === String(cust1._id));
  assert.equal(cust1Group.outstandingDuePoisha, 66000);
  assert.equal(cust1Group.openingDueRemainingPoisha, 6000);
  assert.equal(customerDue.items.find((g) => g.customerId === null).outstandingDuePoisha, 2000);

  const supplierDue = await getReport({ businessId: businessA._id, type: 'supplier-due' });
  assert.equal(supplierDue.totals.suppliersWithBalance, 2); // replacement-only supplier has no group (preserved)
  assert.equal(supplierDue.totals.purchaseDuePoisha, 20000);
  assert.equal(supplierDue.totals.refillCreditPoisha, 10000); // ...but its 3000 charge is in totals
  const sup1Group = supplierDue.items.find((g) => g.supplierId === String(supplier1._id));
  assert.equal(sup1Group.purchaseDuePoisha, 20000);
  assert.equal(sup1Group.refillCreditPoisha, 7000); // (10000 + 2000) - 5000
  const sup2Group = supplierDue.items.find((g) => g.supplierId === String(supplier2._id));
  assert.deepEqual(
    { purchase: sup2Group.purchaseDuePoisha, refill: sup2Group.refillCreditPoisha },
    { purchase: 0, refill: 0 }, // opening_balance payment: present, in neither stream
  );

  const movements = await getReport({ businessId: businessA._id, type: 'stock-movements', from, to, page: 1, limit: 2 });
  assert.equal(movements.total, 4);
  assert.equal(movements.items.length, 2);
  assert.deepEqual(movements.totals, {
    count: 4, quantityIn: 7, quantityOut: 3,
    cylinderQuantityIn: 3, cylinderQuantityOut: 2, accessoryQuantityIn: 4, accessoryQuantityOut: 1,
  });

  const stock = await getReport({ businessId: businessA._id, type: 'current-stock', page: 1, limit: 1 });
  assert.equal(stock.total, 2);
  assert.equal(stock.items.length, 1);
  assert.deepEqual(stock.totals, {
    fullQty: 10, emptyQty: 4, damagedQty: 1, rejectedQty: 2, newQty: 7, accessoryQty: 9, cylinderQty: 24,
  });
});

test('automation aggregation: due reminder, daily and monthly report totals', async () => {
  // cust2's November due is 34 days old (urgent); cust1's is fresh.
  assert.equal(await checkDueReminders(businessA, { now }), 1);
  const notes = await Notification.find({ businessId: businessA._id, type: 'due_reminder' }).lean();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, 'urgent');
  assert.equal(notes[0].data.duePoisha, 30000);
  assert.equal(await checkDueReminders(businessA, { now }), 0); // cooldown

  assert.equal(await generateDailyReport(businessA, now), 1);
  const daily = await Notification.findOne({ businessId: businessA._id, type: 'daily_report' }).lean();
  assert.deepEqual(daily.data, {
    date: '2026-12-14', salesCount: 1, saleTotalPoisha: 103000, cashCollectedPoisha: 43000,
    newDuePoisha: 60000, expenseTotalPoisha: 1500,
    // margin (50000-40000)*2 + (1000-600)*3 = 21200, minus 1500 expense.
    estimatedProfitPoisha: 19700,
  });
  assert.equal(await generateDailyReport(businessA, now), 0); // dedupe

  assert.equal(await generateMonthlyReport(businessA, nov), 1);
  const monthly = await Notification.findOne({ businessId: businessA._id, type: 'monthly_report' }).lean();
  assert.equal(monthly.data.month, '2026-11');
  assert.equal(monthly.data.saleTotalPoisha, 50000);
  assert.equal(monthly.data.expenseTotalPoisha, 9000);
  assert.equal(monthly.data.estimatedProfitPoisha, 1000); // margin 10000 - 9000
  assert.equal(monthly.data.cylinderQuantitySold, 1);
  assert.equal(monthly.data.comparison.saleChangePct, null); // October had no sales
});

const counts = (total = 1) => ({
  lowStock: total, dueReminders: 0, dailyReport: 0, monthlyReport: 0, total,
});

test('scheduler: overlapping run in the same process is skipped, not queued', async () => {
  let releaseRunner;
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { releaseRunner = resolve; });
  let calls = 0;
  const runner = async () => { calls += 1; entered(); await gate; return counts(1); };

  const first = runAllAutomations({ now, leaseKey: 'p2d-overlap', runner });
  await enteredPromise;
  const second = await runAllAutomations({ now, leaseKey: 'p2d-overlap', runner });
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'already_running');
  assert.equal(second.businesses, 0);

  releaseRunner();
  const firstResult = await first;
  assert.equal(firstResult.skipped, false);
  assert.equal(firstResult.businesses, 2);
  assert.equal(firstResult.total, 2);
  assert.equal(calls, 2); // one per active business, second run added none
  assert.equal(await SchedulerLease.findById('p2d-overlap').lean(), null); // released
});

test('scheduler: DB lease held by another instance skips; expired lease is claimed', async () => {
  let calls = 0;
  const runner = async () => { calls += 1; return counts(1); };

  const owner = await acquireSchedulerLease({ leaseKey: 'p2d-held', leaseMs: 60000 });
  assert.ok(owner);
  // A second claim against the live lease loses.
  assert.equal(await acquireSchedulerLease({ leaseKey: 'p2d-held', leaseMs: 60000 }), null);
  const held = await runAllAutomations({ now, leaseKey: 'p2d-held', runner });
  assert.equal(held.skipped, true);
  assert.equal(held.reason, 'lease_held');
  assert.equal(calls, 0);
  assert.equal(await releaseSchedulerLease({ leaseKey: 'p2d-held', owner }), true);

  // Crashed holder: expired lease must not block the next tick.
  const past = new Date(Date.now() - 60000);
  await SchedulerLease.create({ _id: 'p2d-expired', owner: 'dead-instance', acquiredAt: past, expiresAt: past });
  const claimed = await runAllAutomations({ now, leaseKey: 'p2d-expired', runner });
  assert.equal(claimed.skipped, false);
  assert.equal(claimed.businesses, 2);
  assert.equal(calls, 2);
  assert.equal(await SchedulerLease.findById('p2d-expired').lean(), null); // released after run
});

test('scheduler: one tenant failing does not stop the others', async () => {
  const runner = async (business) => {
    if (String(business._id) === String(businessB._id)) throw new Error('tenant boom');
    return counts(2);
  };
  const result = await runAllAutomations({ now, leaseKey: 'p2d-isolation', runner });
  assert.equal(result.skipped, false);
  assert.equal(result.businesses, 2);
  assert.equal(result.total, 2); // business A still ran and counted
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].businessId, String(businessB._id));
  assert.equal(result.failures[0].errorName, 'Error');
});

test('indexes: Phase 2D query indexes exist after syncIndexes', async () => {
  const hasIndex = async (Model, keyPattern) => {
    const indexes = await Model.listIndexes();
    return indexes.some((index) => JSON.stringify(index.key) === JSON.stringify(keyPattern));
  };
  assert.equal(await hasIndex(Sale, { businessId: 1, status: 1, saleDate: -1 }), true);
  assert.equal(await hasIndex(Payment, { businessId: 1, paidAt: -1 }), true);
  assert.equal(await hasIndex(SupplierPayment, { businessId: 1, type: 1, paidAt: -1 }), true);
  assert.equal(await hasIndex(Purchase, { businessId: 1, status: 1, purchasedAt: -1 }), true);
  assert.equal(await hasIndex(RefillReceipt, { businessId: 1, receivedAt: -1 }), true);
  assert.equal(await hasIndex(RefillBatch, { businessId: 1, dispatchedAt: -1 }), true);
  assert.equal(await hasIndex(StockMovement, { businessId: 1, createdAt: -1 }), true);
  assert.equal(await hasIndex(Subscription, { status: 1, currentPeriodEnd: 1 }), true);
  assert.equal(await hasIndex(Business, { status: 1, createdAt: -1 }), true);
  assert.equal(await hasIndex(Customer, { businessId: 1, openingDuePoisha: 1 }), true);
});
