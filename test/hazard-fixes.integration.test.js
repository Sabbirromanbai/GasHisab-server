import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Product from '../src/modules/product.model.js';
import Purchase from '../src/modules/purchase.model.js';
import Sale from '../src/modules/sale.model.js';
import Stock from '../src/modules/stock.model.js';
import StockMovement from '../src/modules/stock-movement.model.js';
import Supplier from '../src/modules/supplier.model.js';
import SupplierPayment from '../src/modules/supplier-payment.model.js';
import User from '../src/modules/user.model.js';
import { createSale } from '../src/modules/sale.service.js';
import { createPurchase, getPurchaseDue, recordPurchasePayment } from '../src/modules/purchase.service.js';
import {
  createRefillRate, dispatchRefillBatch, getSupplierAccountSummary, recordRefillReceipt, recordSupplierPayment,
} from '../src/modules/refill.service.js';
import { getDashboard } from '../src/modules/report.service.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * Hazard fixes (live-system audit):
 *
 * BUG 1 — sales could only draw `Stock.newQty`; the everyday EXCHANGE sale
 * (customer returns an empty, takes a refilled full cylinder) was impossible
 * to record. Sale lines now carry `source: 'new' | 'refill'` (default 'new');
 * 'refill' lines draw `Stock.fullQty` under a typed INSUFFICIENT_REFILL_CYLINDER
 * guard, mixed-source sales work atomically.
 *
 * BUG 2 — `GET /refills/suppliers/:id/account` summed ALL SupplierPayment rows
 * for the supplier, so purchase payments poisoned the refill balance. The
 * refill account now counts ONLY the refill stream (sourceType
 * 'refill_batch', type 'payment'), matching report.service semantics.
 */
let business; let actor; let supplier; let supplier2; let supplier3; let product;
let refillBatch; // business + supplier refill cycle shared by both bug suites

const uniq = (label) => `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const stockOf = () => Stock.findOne({ businessId: business._id, productId: product._id, warehouseId: null }).lean();
const refillSummary = (supplierId) => getSupplierAccountSummary({ businessId: business._id, supplierId, requestedBy: actor._id });
const saleArgs = (over = {}) => ({
  businessId: business._id, actorId: actor._id, invoiceNumber: uniq('INV'),
  items: [{ productId: String(product._id), quantity: 1, unitSellingPricePoisha: 150000 }],
  idempotencyKey: uniq('sale'), ...over,
});

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  business = await Business.create({ name: 'Hazard', slug: uniq('hazard').toLowerCase(), status: 'active' });
  actor = await User.create({ name: 'Owner', email: `${uniq('owner')}@example.test`, status: 'active' });
  await BusinessMember.create({ businessId: business._id, userId: actor._id, role: 'owner', status: 'active' });
  supplier = await Supplier.create({ businessId: business._id, name: uniq('Plant'), brandAuthorizations: [{ brand: 'brand-a' }] });
  supplier2 = await Supplier.create({ businessId: business._id, name: uniq('RefillOnly'), brandAuthorizations: [{ brand: 'brand-a' }] });
  supplier3 = await Supplier.create({ businessId: business._id, name: uniq('PurchaseOnly') });
  product = await Product.create({
    businessId: business._id, brand: 'brand-a', cylinderSizeKg: 12,
    purchasePrice: 100000, sellingPrice: 150000, status: 'active', kind: 'lpg_cylinder',
  });
  for (const M of [Sale, Stock, StockMovement, SupplierPayment, Purchase]) await M.syncIndexes();
  // Start: 10 empties (to dispatch), 5 new, 0 full.
  await Stock.create({ businessId: business._id, productId: product._id, warehouseId: null, fullQty: 0, emptyQty: 10, damagedQty: 0, rejectedQty: 0, newQty: 5 });

  // Seed fullQty through a REAL refill cycle: dispatch 4 empties, receive 4 full.
  await createRefillRate({ businessId: business._id, supplierId: supplier._id, productId: product._id, unitRatePoisha: 25000, createdBy: actor._id });
  refillBatch = await dispatchRefillBatch({
    businessId: business._id, supplierId: supplier._id, dispatchNumber: uniq('DSP'),
    items: [{ productId: product._id, quantity: 4 }], createdBy: actor._id,
  });
  await recordRefillReceipt({
    businessId: business._id, batchId: refillBatch._id, idempotencyKey: uniq('receipt'),
    items: [{ batchItemId: refillBatch.items[0]._id, fullQty: 4 }], receivedBy: actor._id,
  });
  const seeded = await stockOf();
  assert.equal(seeded.emptyQty, 6); // 10 - 4 dispatched
  assert.equal(seeded.fullQty, 4); // 4 refilled received
  assert.equal(seeded.newQty, 5);
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    const db = mongoose.connection.db;
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

// ---------- BUG 1: exchange (refill-source) sales ----------

test('exchange sale: source refill + returned empties draws fullQty, credits emptyQty', async () => {
  const sale = await createSale(saleArgs({
    items: [{ productId: String(product._id), quantity: 2, unitSellingPricePoisha: 150000, source: 'refill', returnedEmptyQty: 2 }],
  }));
  assert.equal(sale.items[0].source, 'refill');
  assert.equal(sale.items[0].returnedEmptyQty, 2);
  assert.equal(sale.total, 300000);

  const stock = await stockOf();
  assert.equal(stock.fullQty, 2); // 4 - 2 sold
  assert.equal(stock.emptyQty, 8); // 6 + 2 returned
  assert.equal(stock.newQty, 5); // untouched

  const movements = await StockMovement.find({ businessId: business._id, sourceId: sale._id }).lean();
  assert.equal(movements.length, 2);
  const out = movements.find((m) => m.movementType === 'sale');
  assert.equal(out.stockBucket, 'full');
  assert.equal(out.direction, 'out');
  assert.equal(out.quantity, 2);
  const exchange = movements.find((m) => m.movementType === 'exchange');
  assert.equal(exchange.stockBucket, 'empty');
  assert.equal(exchange.direction, 'in');
  assert.equal(exchange.quantity, 2);
  assert.equal(String(exchange.movementGroupId), String(out.movementGroupId));

  // Dashboard sales aggregation counts refill-source sales like any sale.
  const dashboard = await getDashboard({ businessId: business._id });
  assert.equal(dashboard.today.sales.count, 1);
  assert.equal(dashboard.today.sales.totalPoisha, 300000);
});

test('insufficient refill stock: typed 409 and the whole sale rolls back', async () => {
  const before = await stockOf();
  const salesBefore = await Sale.countDocuments({ businessId: business._id });
  const movementsBefore = await StockMovement.countDocuments({ businessId: business._id });
  await assert.rejects(
    createSale(saleArgs({
      items: [{ productId: String(product._id), quantity: 3, unitSellingPricePoisha: 150000, source: 'refill', returnedEmptyQty: 3 }],
    })),
    (e) => e.code === 'INSUFFICIENT_REFILL_CYLINDER' && e.status === 409,
  );
  const after = await stockOf();
  assert.equal(after.fullQty, before.fullQty);
  assert.equal(after.emptyQty, before.emptyQty); // returned empties NOT credited on failure
  assert.equal(after.newQty, before.newQty);
  assert.equal(await Sale.countDocuments({ businessId: business._id }), salesBefore);
  assert.equal(await StockMovement.countDocuments({ businessId: business._id }), movementsBefore);
});

test('mixed-source sale: new line draws newQty, refill line draws fullQty, atomically', async () => {
  const sale = await createSale(saleArgs({
    items: [
      { productId: String(product._id), quantity: 1, unitSellingPricePoisha: 150000, source: 'new' },
      { productId: String(product._id), quantity: 1, unitSellingPricePoisha: 150000, source: 'refill', returnedEmptyQty: 1 },
    ],
  }));
  assert.equal(sale.items[0].source, 'new');
  assert.equal(sale.items[1].source, 'refill');
  assert.equal(sale.total, 300000);

  const stock = await stockOf();
  assert.equal(stock.newQty, 4); // 5 - 1
  assert.equal(stock.fullQty, 1); // 2 - 1
  assert.equal(stock.emptyQty, 9); // 8 + 1 returned

  const outs = await StockMovement.find({ businessId: business._id, sourceId: sale._id, movementType: 'sale' }).lean();
  assert.deepEqual(outs.map((m) => m.stockBucket).sort(), ['full', 'new']);
});

test('mixed sale with a short refill line fails cleanly: newQty NOT decremented either', async () => {
  const before = await stockOf();
  await assert.rejects(
    createSale(saleArgs({
      items: [
        { productId: String(product._id), quantity: 1, unitSellingPricePoisha: 150000, source: 'new' },
        { productId: String(product._id), quantity: 99, unitSellingPricePoisha: 150000, source: 'refill' },
      ],
    })),
    (e) => e.code === 'INSUFFICIENT_REFILL_CYLINDER',
  );
  const after = await stockOf();
  assert.equal(after.newQty, before.newQty);
  assert.equal(after.fullQty, before.fullQty);
});

test('invalid source is a typed 400 and creates nothing', async () => {
  const salesBefore = await Sale.countDocuments({ businessId: business._id });
  await assert.rejects(
    createSale(saleArgs({
      items: [{ productId: String(product._id), quantity: 1, unitSellingPricePoisha: 150000, source: 'used' }],
    })),
    (e) => e.code === 'INVALID_SALE_SOURCE' && e.status === 400,
  );
  assert.equal(await Sale.countDocuments({ businessId: business._id }), salesBefore);
});

test('default source: old payload shape (no source) sells new stock, stored as new', async () => {
  const sale = await createSale(saleArgs()); // no `source` anywhere — pre-extension payload
  assert.equal(sale.items[0].source, 'new');
  const stock = await stockOf();
  assert.equal(stock.newQty, 3); // 4 - 1
  assert.equal(stock.fullQty, 1); // untouched
  const [movement] = await StockMovement.find({ businessId: business._id, sourceId: sale._id }).lean();
  assert.equal(movement.stockBucket, 'new');
});

// ---------- BUG 2: refill supplier account must ignore purchase money ----------

test('refill account: purchase payments never net against refill charges', async () => {
  // The shared refill cycle charged 4 x 25000 = 100000, nothing paid yet.
  const initial = await refillSummary(supplier._id);
  assert.equal(initial.refillChargesPoisha, 100000);
  assert.equal(initial.paymentsPoisha, 0);
  assert.equal(initial.balancePoisha, 100000);

  // A big PURCHASE from the same plant, paid in full (1,000,000 poisha) —
  // exactly the hazard scenario that used to drag the refill balance negative.
  const purchase = await createPurchase({
    businessId: business._id, supplierId: supplier._id, actorId: actor._id,
    items: [{ productId: String(product._id), quantity: 10, unitCostPoisha: 100000, sellingPricePoisha: 140000 }],
    idempotencyKey: uniq('purchase'),
  });
  assert.equal(purchase.totalAmountPoisha, 1000000);
  await recordPurchasePayment({
    businessId: business._id, purchaseId: purchase._id, paidBy: actor._id,
    amountPoisha: 1000000, method: 'bank', idempotencyKey: uniq('purchase-payment'),
  });

  const afterPurchase = await refillSummary(supplier._id);
  assert.equal(afterPurchase.refillChargesPoisha, 100000);
  assert.equal(afterPurchase.paymentsPoisha, 0); // purchase payment NOT counted
  assert.equal(afterPurchase.balancePoisha, 100000); // NOT -900000

  // A partial REFILL payment moves only the refill balance.
  await recordSupplierPayment({
    businessId: business._id, supplierId: supplier._id, batchId: refillBatch._id,
    idempotencyKey: uniq('refill-payment'), amountPoisha: 25000, method: 'bkash', timing: 'later', paidBy: actor._id,
  });
  const afterRefillPayment = await refillSummary(supplier._id);
  assert.equal(afterRefillPayment.paymentsPoisha, 25000);
  assert.equal(afterRefillPayment.balancePoisha, 75000);

  // Purchase ledger unaffected by the refill payment.
  const due = await getPurchaseDue(purchase._id, business._id);
  assert.equal(due.amountPaidPoisha, 1000000);
  assert.equal(due.amountDuePoisha, 0);
  assert.equal(due.paymentStatus, 'paid');
});

test('refill-only supplier: account behaves exactly as before', async () => {
  await createRefillRate({ businessId: business._id, supplierId: supplier2._id, productId: product._id, unitRatePoisha: 20000, createdBy: actor._id });
  const batch = await dispatchRefillBatch({
    businessId: business._id, supplierId: supplier2._id, dispatchNumber: uniq('DSP'),
    items: [{ productId: product._id, quantity: 2 }], createdBy: actor._id,
  });
  await recordRefillReceipt({
    businessId: business._id, batchId: batch._id, idempotencyKey: uniq('receipt'),
    items: [{ batchItemId: batch.items[0]._id, fullQty: 2 }], receivedBy: actor._id,
  });
  await recordSupplierPayment({
    businessId: business._id, supplierId: supplier2._id, batchId: batch._id,
    idempotencyKey: uniq('refill-payment'), amountPoisha: 40000, method: 'cash', timing: 'later', paidBy: actor._id,
  });
  const summary = await refillSummary(supplier2._id);
  assert.equal(summary.refillChargesPoisha, 40000); // 2 x 20000
  assert.equal(summary.paymentsPoisha, 40000);
  assert.equal(summary.balancePoisha, 0);
});

test('purchase-only supplier: refill account is all zeros', async () => {
  const purchase = await createPurchase({
    businessId: business._id, supplierId: supplier3._id, actorId: actor._id,
    items: [{ productId: String(product._id), quantity: 1, unitCostPoisha: 50000, sellingPricePoisha: 70000 }],
    idempotencyKey: uniq('purchase'),
  });
  await recordPurchasePayment({
    businessId: business._id, purchaseId: purchase._id, paidBy: actor._id,
    amountPoisha: 50000, method: 'cash', idempotencyKey: uniq('purchase-payment'),
  });
  const summary = await refillSummary(supplier3._id);
  assert.equal(summary.refillChargesPoisha, 0);
  assert.equal(summary.replacementChargesPoisha, 0);
  assert.equal(summary.paymentsPoisha, 0);
  assert.equal(summary.balancePoisha, 0);
});
