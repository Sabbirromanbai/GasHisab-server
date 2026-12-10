import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Expense from '../src/modules/expense.model.js';
import Notification from '../src/modules/notification.model.js';
import Product from '../src/modules/product.model.js';
import Sale from '../src/modules/sale.model.js';
import Stock from '../src/modules/stock.model.js';
import StockMovement from '../src/modules/stock-movement.model.js';
import Supplier from '../src/modules/supplier.model.js';
import User from '../src/modules/user.model.js';
import { checkLowStock, listNotifications } from '../src/modules/automation.service.js';
import { createProduct } from '../src/modules/catalog.service.js';
import { createCustomer, getCustomerDue, recordOpeningDuePayment } from '../src/modules/customer.service.js';
import { listStockMovements } from '../src/modules/inventory.service.js';
import { dispatchRefillBatch } from '../src/modules/refill.service.js';
import { getDashboard, getReport, validateReportRange } from '../src/modules/report.service.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/** Dealer-UX fixes: alert labels, report names/splits/month balance,
 *  stock history date handling, opening stock/due, Bangla refill errors. */
let business; let actor; let cylinder; let accessory; let customer;
const now = new Date();
const dhakaToday = new Date(now.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  const stamp = Date.now();
  business = await Business.create({ name: 'UX', slug: `ux-${stamp}`, status: 'active' });
  actor = await User.create({ name: 'Owner', email: `ux-${stamp}@example.test`, status: 'active' });
  await BusinessMember.create({ businessId: business._id, userId: actor._id, role: 'owner', status: 'active' });
  cylinder = await Product.create({
    businessId: business._id, kind: 'lpg_cylinder', brand: 'omera', cylinderSizeKg: 12,
    purchasePrice: 40000, sellingPrice: 50000, status: 'active',
  });
  accessory = await Product.create({
    businessId: business._id, kind: 'accessory', nameBn: 'রেগুলেটর', nameEn: 'Regulator',
    purchasePrice: 20000, sellingPrice: 30000, status: 'active',
  });
  customer = await createCustomer({
    businessId: business._id, actorId: actor._id, name: 'Rahim Uddin', mobile: '01712345678',
    openingDuePoisha: 50000, // আগের বাকি ৫০০ টাকা
  });
  for (const M of [Sale, Stock, StockMovement, Notification]) await M.syncIndexes();
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    const db = mongoose.connection.db;
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

test('low-stock alert names an accessory by its name, never "undefined"', async () => {
  await Stock.create({ businessId: business._id, productId: accessory._id, warehouseId: null, accessoryQty: 2 });
  await Stock.create({ businessId: business._id, productId: cylinder._id, warehouseId: null, fullQty: 50, newQty: 0 });
  const created = await checkLowStock(business, { now });
  assert.equal(created, 1); // only the accessory is low
  const note = await Notification.findOne({ businessId: business._id, type: 'low_stock' }).lean();
  assert.equal(note.title, 'Low stock: রেগুলেটর');
  assert.ok(!note.body.includes('undefined'));
  assert.equal(note.data.accessoryQty, 2);
  assert.equal(note.data.totalQty, 2);
});

test('stored broken alert ("undefinedkg") is repaired on list and on re-check', async () => {
  // Simulate an alert saved before the label fix.
  const broken = {
    title: 'Low stock: undefinedkg',
    body: 'undefinedkg এর stock কমে গেছে — মাত্র 2টি আছে (সীমা 10)। তাড়াতাড়ি stock আনুন।',
  };
  await Notification.updateOne(
    { businessId: business._id, type: 'low_stock' },
    { $set: { ...broken, 'data.productName': 'undefinedkg' } },
  );

  const { notifications } = await listNotifications({ businessId: business._id });
  const listed = notifications.find((n) => n.type === 'low_stock');
  assert.equal(listed.title, 'Low stock: রেগুলেটর');
  assert.ok(!listed.body.includes('undefined'));
  assert.equal(listed.data.productName, 'রেগুলেটর');
  // Repair is persisted, not just cosmetic.
  const stored = await Notification.findById(listed._id).lean();
  assert.equal(stored.title, 'Low stock: রেগুলেটর');

  // "Check now" inside the cooldown creates no duplicate, but refreshes
  // a broken stored alert instead of keeping the bad text.
  await Notification.updateOne({ _id: listed._id }, { $set: broken });
  const created = await checkLowStock(business, { now });
  assert.equal(created, 0);
  const refreshed = await Notification.findById(listed._id).lean();
  assert.equal(refreshed.title, 'Low stock: রেগুলেটর');
  assert.ok(!refreshed.body.includes('undefined'));
  assert.equal(await Notification.countDocuments({ businessId: business._id, type: 'low_stock' }), 1);
});

test('sales report carries customerName and splits cylinder/accessory qty', async () => {
  await Sale.create({
    businessId: business._id, customerId: customer._id, invoiceNumber: `ux-${Date.now()}`,
    saleDate: now,
    items: [
      { productId: cylinder._id, kind: 'lpg_cylinder', brand: 'omera', cylinderSizeKg: 12, quantity: 2, unitPrice: 50000, lineTotal: 100000 },
      { productId: accessory._id, kind: 'accessory', name: 'রেগুলেটর', quantity: 3, unitPrice: 30000, lineTotal: 90000 },
    ],
    subtotal: 190000, discount: 0, total: 190000, paidAmount: 90000, dueAmount: 100000,
    status: 'partially_paid', createdBy: actor._id,
  });
  const report = await getReport({ businessId: business._id, type: 'sales', from: dhakaToday, to: dhakaToday });
  assert.equal(report.items.length, 1);
  assert.equal(report.items[0].customerName, 'Rahim Uddin');
  assert.equal(report.totals.quantity, 5);
  assert.equal(report.totals.cylinderQuantity, 2);
  assert.equal(report.totals.accessoryQuantity, 3);
});

test('opening due counts in customer due, dashboard and customer-due report; payment pays it down', async () => {
  // Sale due 100000 + opening due 50000.
  let due = await getCustomerDue({ businessId: business._id, customerId: customer._id });
  assert.equal(due.openingDueRemainingPoisha, 50000);
  assert.equal(due.outstandingDuePoisha, 150000);

  const dash = await getDashboard({ businessId: business._id, now });
  assert.equal(dash.customerDue.outstandingDuePoisha, 150000);
  assert.equal(dash.customerDue.openingDueRemainingPoisha, 50000);
  assert.equal(dash.stock.accessoryQty, 2);
  assert.equal(dash.today.sales.cylinderQuantity, 2);
  assert.equal(dash.today.sales.accessoryQuantity, 3);

  const report = await getReport({ businessId: business._id, type: 'customer-due' });
  assert.equal(report.items[0].customerName, 'Rahim Uddin');
  assert.equal(report.totals.outstandingDuePoisha, 150000);

  const paid = await recordOpeningDuePayment({
    businessId: business._id, actorId: actor._id, customerId: customer._id,
    amountPoisha: 20000, method: 'cash', idempotencyKey: `ux-open-${Date.now()}`,
  });
  assert.equal(paid.openingDueRemainingPoisha, 30000);
  due = await getCustomerDue({ businessId: business._id, customerId: customer._id });
  assert.equal(due.outstandingDuePoisha, 130000);
  await assert.rejects(
    recordOpeningDuePayment({
      businessId: business._id, actorId: actor._id, customerId: customer._id,
      amountPoisha: 999999, method: 'cash', idempotencyKey: `ux-open2-${Date.now()}`,
    }),
    (e) => e.code === 'AMOUNT_EXCEEDS_OPENING_DUE',
  );
});

test('month balance subtracts expenses', async () => {
  await Expense.create({
    businessId: business._id, expenseNumber: `EXP-UX-${Date.now()}`,
    categoryId: new mongoose.Types.ObjectId(), category: 'transport', amountPoisha: 7000,
    expenseDate: now, method: 'cash', status: 'posted', createdBy: actor._id,
    idempotencyKey: `ux-exp-${Date.now()}`, requestHash: 'h',
  });
  const dash = await getDashboard({ businessId: business._id, now });
  assert.equal(dash.month.expensePoisha, 7000);
  assert.equal(dash.month.netPoisha, dash.month.incomePoisha - dash.month.outflowPoisha - 7000);
});

test('stock history: date-only from=to=today returns today movements with productName', async () => {
  await StockMovement.create({
    businessId: business._id, productId: cylinder._id, movementType: 'adjustment',
    quantity: 4, stockBucket: 'full', direction: 'in', reason: 'test', createdBy: actor._id,
  });
  const { movements, total } = await listStockMovements({ businessId: business._id, from: dhakaToday, to: dhakaToday });
  assert.equal(total, 1);
  assert.equal(movements[0].productName, 'omera 12kg');

  const report = await getReport({ businessId: business._id, type: 'stock-movements', from: dhakaToday, to: dhakaToday });
  assert.equal(report.totals.count, 1);
  assert.equal(report.items[0].productName, 'omera 12kg');
  assert.equal(report.totals.cylinderQuantityIn, 4);

  const range = validateReportRange(dhakaToday, dhakaToday);
  assert.equal(range.toExclusive - range.from, 24 * 60 * 60 * 1000);
});

test('product creation with openingStock creates stock row + opening movement', async () => {
  const product = await createProduct({
    businessId: business._id, kind: 'lpg_cylinder', brand: 'bashundhara', cylinderSizeKg: 12,
    purchasePrice: 40000, sellingPrice: 50000, openingStock: 15, actorId: actor._id,
  });
  const stock = await Stock.findOne({ businessId: business._id, productId: product._id }).lean();
  assert.equal(stock.fullQty, 15);
  const movements = await StockMovement.find({ businessId: business._id, productId: product._id, sourceType: 'opening_stock' }).lean();
  assert.equal(movements.length, 1);
  assert.equal(movements[0].quantity, 15);
  assert.equal(movements[0].direction, 'in');
});

test('refill dispatch without a rate fails with a plain Bangla message', async () => {
  const supplier = await Supplier.create({
    businessId: business._id, name: 'Plant', status: 'active',
    brandAuthorizations: [{ brand: 'omera', status: 'active' }],
  });
  await assert.rejects(
    dispatchRefillBatch({
      businessId: business._id, supplierId: supplier._id, dispatchNumber: `ux-d-${Date.now()}`,
      items: [{ productId: cylinder._id, quantity: 1 }], createdBy: actor._id,
    }),
    (e) => e.code === 'REFILL_RATE_NOT_FOUND' && e.message.includes('refill rate সেট করা নেই'),
  );
});
