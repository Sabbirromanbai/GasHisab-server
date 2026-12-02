import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Customer from '../src/modules/customer.model.js';
import Payment from '../src/modules/payment.model.js';
import Product from '../src/modules/product.model.js';
import Purchase from '../src/modules/purchase.model.js';
import RefillBatch from '../src/modules/refill-batch.model.js';
import RefillReceipt from '../src/modules/refill-receipt.model.js';
import Sale from '../src/modules/sale.model.js';
import Stock from '../src/modules/stock.model.js';
import StockMovement from '../src/modules/stock-movement.model.js';
import Supplier from '../src/modules/supplier.model.js';
import SupplierPayment from '../src/modules/supplier-payment.model.js';
import User from '../src/modules/user.model.js';
import { getDashboard, getReport } from '../src/modules/report.service.js';
import { ValidationError } from '../src/errors.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

let businessA; let businessB; let actorA; let customerA; let supplierA; let productA;
const now = new Date();

const makeSale = (over = {}) => Sale.create({
  businessId: businessA._id, customerId: customerA._id,
  invoiceNumber: `inv-${Math.random().toString(16).slice(2)}`,
  saleDate: now,
  items: [{ productId: productA._id, kind: 'lpg_cylinder', brand: 'a', cylinderSizeKg: 12, quantity: 2, unitPrice: 50000, lineTotal: 100000 }],
  subtotal: 100000, discount: 0, total: 100000, paidAmount: 40000, dueAmount: 60000,
  status: 'partially_paid', createdBy: actorA._id, ...over,
});

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  const stamp = Date.now();
  businessA = await Business.create({ name: 'A', slug: `rep-a-${stamp}`, status: 'active' });
  businessB = await Business.create({ name: 'B', slug: `rep-b-${stamp}`, status: 'active' });
  actorA = await User.create({ name: 'A', email: `rep-a-${stamp}@example.test`, status: 'active' });
  await BusinessMember.create({ businessId: businessA._id, userId: actorA._id, role: 'owner', status: 'active' });
  customerA = await Customer.create({ businessId: businessA._id, name: 'Cust A', status: 'active' });
  supplierA = await Supplier.create({ businessId: businessA._id, name: 'Plant A', status: 'active', brandAuthorizations: [{ brand: 'a', status: 'active' }] });
  productA = await Product.create({ businessId: businessA._id, brand: 'a', cylinderSizeKg: 12, purchasePrice: 100, sellingPrice: 200, status: 'active', kind: 'lpg_cylinder' });
  for (const M of [Sale, Payment, Purchase, SupplierPayment, Stock, StockMovement, RefillBatch, RefillReceipt]) await M.syncIndexes();
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    const db = mongoose.connection.db;
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

test('empty data: dashboard is all zeros including a zero expense total', async () => {
  const dash = await getDashboard({ businessId: businessB._id, now });
  assert.equal(dash.today.sales.count, 0);
  assert.equal(dash.today.sales.totalPoisha, 0);
  assert.equal(dash.today.refill.receiptCount, 0);
  assert.equal(dash.today.refill.cylindersReceived, 0);
  assert.equal(dash.customerDue.outstandingDuePoisha, 0);
  assert.equal(dash.supplierDue.purchaseDuePoisha, 0);
  assert.equal(dash.supplierDue.refillCreditPoisha, 0);
  assert.deepEqual(
    { full: dash.stock.fullQty, empty: dash.stock.emptyQty, damaged: dash.stock.damagedQty, rejected: dash.stock.rejectedQty, newQty: dash.stock.newQty },
    { full: 0, empty: 0, damaged: 0, rejected: 0, newQty: 0 },
  );
  assert.equal(dash.month.incomePoisha, 0);
  assert.equal(dash.month.outflowPoisha, 0);
  // Step 8 Expense module now present: a business with no expenses reports a
  // real zero total (previously `null` + an "unavailable" note).
  assert.equal(dash.month.expensePoisha, 0);
  assert.equal(dash.month.expenseNote, undefined);
});

test('dashboard math: sales, refill, dues, stock, month income/outflow; no double-count', async () => {
  // Sale today: total 100000, paid cache 40000, due 60000 (2 cylinders).
  const sale = await makeSale();
  // Cancelled sale must be excluded everywhere.
  await makeSale({ status: 'cancelled', paidAmount: 0, dueAmount: 100000 });
  // Append-only customer payment 40000 this month — income counts THIS once,
  // not Payment.amount + Sale.paidAmount (which would double-count to 80000).
  await Payment.create({ businessId: businessA._id, saleId: sale._id, customerId: customerA._id, amount: 40000, method: 'cash', receivedBy: actorA._id, paidAt: now });

  // Purchase (posted): obligation 30000; purchase payment 10000 -> due 20000.
  const purchase = await Purchase.create({
    businessId: businessA._id, supplierId: supplierA._id, purchasedAt: now,
    items: [{ productId: productA._id, kind: 'lpg_cylinder', quantity: 3, unitCostPoisha: 10000, sellingPricePoisha: 15000, lineTotalPoisha: 30000 }],
    totalAmountPoisha: 30000, totalSellingPoisha: 45000, paymentStatus: 'partially_paid',
    amountPaidPoisha: 10000, amountDuePoisha: 20000, status: 'posted', createdBy: actorA._id,
    idempotencyKey: `rep-pur-${Date.now()}`, requestHash: 'h',
  });
  await SupplierPayment.create({
    businessId: businessA._id, supplierId: supplierA._id, sourceType: 'purchase', sourceId: purchase._id, purchaseId: purchase._id,
    type: 'payment', timing: 'later', paidAt: now, idempotencyKey: `rep-pay-pur-${Date.now()}`, requestHash: 'h',
    amountPoisha: 10000, method: 'cash', paidBy: actorA._id,
  });

  // Refill: receipt today, 5 full @2000 = 10000 charge (+1 rejected, 1 damaged, not charged).
  const batch = await RefillBatch.create({
    businessId: businessA._id, supplierId: supplierA._id, dispatchNumber: `d-${Date.now()}`, requestHash: 'h',
    brand: 'a', dispatchedAt: now,
    items: [{ productId: productA._id, brand: 'a', cylinderSizeKg: 12, dispatchedQty: 7, receivedQty: 7, rateId: new mongoose.Types.ObjectId(), unitRatePoisha: 2000 }],
    status: 'received', createdBy: actorA._id,
  });
  await RefillReceipt.create({
    businessId: businessA._id, supplierId: supplierA._id, batchId: batch._id,
    idempotencyKey: `rep-rcpt-${Date.now()}`, requestHash: 'h', receivedAt: now,
    items: [{ batchItemId: batch.items[0]._id, productId: productA._id, brand: 'a', cylinderSizeKg: 12, fullQty: 5, rejectedQty: 1, damagedQty: 1, unitRatePoisha: 2000, chargePoisha: 10000 }],
    receivedBy: actorA._id,
  });
  // Refill payment 4000 -> refill credit 10000 - 4000 = 6000, SEPARATE from purchase due.
  await SupplierPayment.create({
    businessId: businessA._id, supplierId: supplierA._id, batchId: batch._id, sourceType: 'refill_batch', sourceId: batch._id,
    type: 'payment', timing: 'receiving', paidAt: now, idempotencyKey: `rep-pay-ref-${Date.now()}`, requestHash: 'h',
    amountPoisha: 4000, method: 'bkash', paidBy: actorA._id,
  });

  await Stock.create({ businessId: businessA._id, productId: productA._id, warehouseId: null, fullQty: 10, emptyQty: 4, damagedQty: 1, rejectedQty: 2, newQty: 7 });

  const dash = await getDashboard({ businessId: businessA._id, now });
  // today sales (cancelled excluded)
  assert.equal(dash.today.sales.count, 1);
  assert.equal(dash.today.sales.quantity, 2);
  assert.equal(dash.today.sales.totalPoisha, 100000);
  assert.equal(dash.today.sales.paidPoisha, 40000);
  assert.equal(dash.today.sales.duePoisha, 60000);
  // today refill
  assert.equal(dash.today.refill.receiptCount, 1);
  assert.equal(dash.today.refill.cylindersReceived, 7);
  assert.equal(dash.today.refill.fullQty, 5);
  assert.equal(dash.today.refill.chargePoisha, 10000);
  assert.equal(dash.today.refill.dispatchedQty, 7);
  // customer due (cancelled excluded)
  assert.equal(dash.customerDue.outstandingDuePoisha, 60000);
  assert.equal(dash.customerDue.salesWithDue, 1);
  assert.equal(dash.customerDue.customersWithDue, 1);
  // supplier separation: purchase due 20000, refill credit 6000, never merged
  assert.equal(dash.supplierDue.purchaseDuePoisha, 20000);
  assert.equal(dash.supplierDue.purchaseObligationsPoisha, 30000);
  assert.equal(dash.supplierDue.purchasePaidPoisha, 10000);
  assert.equal(dash.supplierDue.refillCreditPoisha, 6000);
  assert.equal(dash.supplierDue.refillChargesPoisha, 10000);
  assert.equal(dash.supplierDue.refillPaidPoisha, 4000);
  assert.equal(dash.supplierDue.combined, false);
  // stock buckets, new separate
  assert.deepEqual(
    { full: dash.stock.fullQty, empty: dash.stock.emptyQty, damaged: dash.stock.damagedQty, rejected: dash.stock.rejectedQty, newQty: dash.stock.newQty },
    { full: 10, empty: 4, damaged: 1, rejected: 2, newQty: 7 },
  );
  // month: income = the single Payment row (40000), NOT 40000 + Sale.paidAmount
  assert.equal(dash.month.incomePoisha, 40000);
  // month outflow = purchase payment 10000 + refill payment 4000, each once
  assert.equal(dash.month.outflowPoisha, 14000);
  assert.equal(dash.month.netPoisha, 26000);
  assert.equal(dash.month.expensePoisha, 0); // no expenses recorded for business A
});

test('tenant isolation: business B sees none of business A data in dashboard or reports', async () => {
  const dashB = await getDashboard({ businessId: businessB._id, now });
  assert.equal(dashB.today.sales.count, 0);
  assert.equal(dashB.customerDue.outstandingDuePoisha, 0);
  assert.equal(dashB.supplierDue.purchaseDuePoisha, 0);
  assert.equal(dashB.stock.fullQty, 0);

  const from = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const to = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const salesB = await getReport({ businessId: businessB._id, type: 'sales', from, to });
  assert.equal(salesB.total, 0);
  assert.equal(salesB.totals.totalPoisha, 0);
  const stockB = await getReport({ businessId: businessB._id, type: 'current-stock' });
  assert.equal(stockB.total, 0);
});

test('reports: totals, pagination, due groupings, stock movements, range validation', async () => {
  const from = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const to = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();

  const sales = await getReport({ businessId: businessA._id, type: 'sales', from, to });
  assert.equal(sales.totals.count, 1); // cancelled excluded
  assert.equal(sales.totals.totalPoisha, 100000);
  assert.equal(sales.totals.duePoisha, 60000);

  const purchases = await getReport({ businessId: businessA._id, type: 'purchases', from, to });
  assert.equal(purchases.totals.count, 1);
  assert.equal(purchases.totals.totalAmountPoisha, 30000);
  assert.equal(purchases.totals.duePoisha, 20000);

  const refills = await getReport({ businessId: businessA._id, type: 'refills', from, to });
  assert.equal(refills.totals.receiptCount, 1);
  assert.equal(refills.totals.cylindersReceived, 7);
  assert.equal(refills.totals.chargePoisha, 10000);

  const customerDue = await getReport({ businessId: businessA._id, type: 'customer-due' });
  assert.equal(customerDue.totals.outstandingDuePoisha, 60000);
  assert.equal(customerDue.items.length, 1);
  assert.equal(String(customerDue.items[0].customerId), String(customerA._id));

  const supplierDue = await getReport({ businessId: businessA._id, type: 'supplier-due' });
  assert.equal(supplierDue.totals.purchaseDuePoisha, 20000);
  assert.equal(supplierDue.totals.refillCreditPoisha, 6000);
  assert.equal(supplierDue.totals.combined, false);
  assert.equal(supplierDue.items[0].purchaseDuePoisha, 20000);
  assert.equal(supplierDue.items[0].refillCreditPoisha, 6000);

  await StockMovement.create({
    businessId: businessA._id, productId: productA._id, warehouseId: null, movementType: 'purchase',
    quantity: 3, stockBucket: 'new', direction: 'in', sourceType: 'purchase', createdBy: actorA._id,
  });
  const movements = await getReport({ businessId: businessA._id, type: 'stock-movements', from, to });
  assert.equal(movements.totals.count, 1);
  assert.equal(movements.totals.quantityIn, 3);
  assert.equal(movements.totals.quantityOut, 0);

  const stock = await getReport({ businessId: businessA._id, type: 'current-stock', page: 1, limit: 1 });
  assert.equal(stock.totals.fullQty, 10);
  assert.equal(stock.totals.newQty, 7);
  assert.equal(stock.items.length, 1);

  // pagination: sales page size 1 still reports full totals
  const paged = await getReport({ businessId: businessA._id, type: 'sales', from, to, page: 1, limit: 1 });
  assert.equal(paged.items.length, 1);
  assert.equal(paged.total, 1);
  assert.equal(paged.totals.totalPoisha, 100000);

  // validation: unknown type, missing range for dated reports, oversized range
  // 'expenses' is a valid report type now (Step 8); probe with a bogus type.
  await assert.rejects(getReport({ businessId: businessA._id, type: 'bogus-type', from, to }), (e) => e.code === 'INVALID_REPORT_TYPE');
  await assert.rejects(getReport({ businessId: businessA._id, type: 'sales' }), (e) => e.code === 'INVALID_DATE_RANGE');
  await assert.rejects(
    getReport({ businessId: businessA._id, type: 'sales', from: '2024-01-01', to: '2026-06-01' }),
    (e) => e.code === 'DATE_RANGE_TOO_LARGE',
  );
  await assert.rejects(getReport({ businessId: 'nope', type: 'sales', from, to }), ValidationError);
});

test('read-only: dashboard + reports mutate nothing', async () => {
  const countsBefore = {
    sales: await Sale.countDocuments({ businessId: businessA._id }),
    payments: await Payment.countDocuments({ businessId: businessA._id }),
    supplierPayments: await SupplierPayment.countDocuments({ businessId: businessA._id }),
    stocks: await Stock.countDocuments({ businessId: businessA._id }),
  };
  await getDashboard({ businessId: businessA._id, now });
  await getReport({ businessId: businessA._id, type: 'current-stock' });
  await getReport({ businessId: businessA._id, type: 'supplier-due' });
  assert.equal(await Sale.countDocuments({ businessId: businessA._id }), countsBefore.sales);
  assert.equal(await Payment.countDocuments({ businessId: businessA._id }), countsBefore.payments);
  assert.equal(await SupplierPayment.countDocuments({ businessId: businessA._id }), countsBefore.supplierPayments);
  assert.equal(await Stock.countDocuments({ businessId: businessA._id }), countsBefore.stocks);
});
