import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Product from '../src/modules/product.model.js';
import Sale from '../src/modules/sale.model.js';
import Stock from '../src/modules/stock.model.js';
import StockMovement from '../src/modules/stock-movement.model.js';
import User from '../src/modules/user.model.js';
import { createSale } from '../src/modules/sale.service.js';
import { getReport } from '../src/modules/report.service.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * Sale exchange-return extension (Step 5): a sale line may record
 * `returnedEmptyQty` — EMPTY cylinders of the line's own product handed back
 * with the sale. They credit `Stock.emptyQty` via an append-only `exchange`
 * movement in the same transaction; returns can never exceed the sold qty;
 * sales without returns are completely unchanged.
 */
let businessA; let businessB; let actorA; let actorB; let productA; let productB;

const saleItem = (productId, over = {}) => ({ productId: String(productId), quantity: 1, unitSellingPricePoisha: 15000, ...over });

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  businessA = await Business.create({ name: 'A', slug: `ret-a-${Date.now()}`, status: 'active' });
  businessB = await Business.create({ name: 'B', slug: `ret-b-${Date.now()}`, status: 'active' });
  actorA = await User.create({ name: 'A', email: `ret-a-${Date.now()}@example.test`, status: 'active' });
  actorB = await User.create({ name: 'B', email: `ret-b-${Date.now()}@example.test`, status: 'active' });
  await BusinessMember.create([
    { businessId: businessA._id, userId: actorA._id, role: 'owner', status: 'active' },
    { businessId: businessB._id, userId: actorB._id, role: 'owner', status: 'active' },
  ]);
  productA = await Product.create({ businessId: businessA._id, brand: 'a', cylinderSizeKg: 12, purchasePrice: 100, sellingPrice: 200, status: 'active', kind: 'lpg_cylinder' });
  productB = await Product.create({ businessId: businessB._id, brand: 'b', cylinderSizeKg: 12, purchasePrice: 100, sellingPrice: 200, status: 'active', kind: 'lpg_cylinder' });
  for (const M of [Sale, Stock, StockMovement]) await M.syncIndexes();
  // A: 10 new, 2 empty. B: 4 new, 0 empty.
  await Stock.create([
    { businessId: businessA._id, productId: productA._id, warehouseId: null, fullQty: 0, emptyQty: 2, damagedQty: 0, rejectedQty: 0, newQty: 10 },
    { businessId: businessB._id, productId: productB._id, warehouseId: null, fullQty: 0, emptyQty: 0, damagedQty: 0, rejectedQty: 0, newQty: 4 },
  ]);
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    const db = mongoose.connection.db;
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

const baseSale = (over = {}) => ({
  businessId: businessA._id, actorId: actorA._id, invoiceNumber: `INV-${Math.random().toString(16).slice(2)}`,
  items: [saleItem(productA._id)], idempotencyKey: `r-${Math.random().toString(16).slice(2)}`, ...over,
});
const stockOf = (businessId, productId) => Stock.findOne({ businessId, productId, warehouseId: null }).lean();

test('sale with full exchange return: newQty out, emptyQty credited, exchange movement appended', async () => {
  const sale = await createSale(baseSale({
    invoiceNumber: `RET-FULL-${Date.now()}`,
    items: [saleItem(productA._id, { quantity: 3, returnedEmptyQty: 3 })],
  }));
  assert.equal(sale.items[0].returnedEmptyQty, 3);

  const stock = await stockOf(businessA._id, productA._id);
  assert.equal(stock.newQty, 7); // 10 - 3 sold
  assert.equal(stock.emptyQty, 5); // 2 + 3 returned

  const movements = await StockMovement.find({ businessId: businessA._id, sourceId: sale._id }).sort({ movementType: 1 }).lean();
  assert.equal(movements.length, 2);
  const exchange = movements.find((m) => m.movementType === 'exchange');
  assert.ok(exchange);
  assert.equal(exchange.stockBucket, 'empty');
  assert.equal(exchange.direction, 'in');
  assert.equal(exchange.quantity, 3);
  assert.equal(exchange.sourceType, 'sale');
  assert.equal(String(exchange.sourceLineId), String(sale.items[0]._id));
  assert.equal(String(exchange.movementGroupId), String(movements[0].movementGroupId)); // same logical op
  const out = movements.find((m) => m.movementType === 'sale');
  assert.equal(out.stockBucket, 'new');
  assert.equal(out.direction, 'out');

  // current-stock report reflects the credited empties
  const report = await getReport({ businessId: businessA._id, type: 'current-stock' });
  const row = report.items.find((i) => String(i.productId) === String(productA._id));
  assert.equal(row.emptyQty, 5);
  assert.equal(row.newQty, 7);
});

test('partial return: returned < sold credits only the returned qty', async () => {
  const before = await stockOf(businessA._id, productA._id);
  const sale = await createSale(baseSale({
    invoiceNumber: `RET-PART-${Date.now()}`,
    items: [saleItem(productA._id, { quantity: 4, returnedEmptyQty: 1 })],
  }));
  assert.equal(sale.items[0].returnedEmptyQty, 1);
  const after = await stockOf(businessA._id, productA._id);
  assert.equal(after.newQty, before.newQty - 4);
  assert.equal(after.emptyQty, before.emptyQty + 1);
});

test('returned > sold is rejected and rolls back: no sale, no stock change', async () => {
  const before = await stockOf(businessA._id, productA._id);
  const salesBefore = await Sale.countDocuments({ businessId: businessA._id });
  await assert.rejects(
    createSale(baseSale({ items: [saleItem(productA._id, { quantity: 2, returnedEmptyQty: 3 })] })),
    (e) => e.code === 'RETURNED_EMPTY_EXCEEDS_SOLD',
  );
  const after = await stockOf(businessA._id, productA._id);
  assert.equal(after.newQty, before.newQty);
  assert.equal(after.emptyQty, before.emptyQty);
  assert.equal(await Sale.countDocuments({ businessId: businessA._id }), salesBefore);
});

test('invalid returned quantities are rejected (negative, fractional)', async () => {
  await assert.rejects(
    createSale(baseSale({ items: [saleItem(productA._id, { quantity: 1, returnedEmptyQty: -1 })] })),
    (e) => e.code === 'INVALID_RETURNED_EMPTY_QTY',
  );
  await assert.rejects(
    createSale(baseSale({ items: [saleItem(productA._id, { quantity: 1, returnedEmptyQty: 0.5 })] })),
    (e) => e.code === 'INVALID_RETURNED_EMPTY_QTY',
  );
});

test('sale without returns is unchanged: no returnedEmptyQty stored, no exchange movement, emptyQty untouched', async () => {
  const before = await stockOf(businessA._id, productA._id);
  const sale = await createSale(baseSale({
    invoiceNumber: `RET-NONE-${Date.now()}`,
    items: [saleItem(productA._id, { quantity: 1 })],
  }));
  assert.equal(sale.items[0].returnedEmptyQty, undefined);
  const stored = await Sale.findById(sale._id).lean();
  assert.equal('returnedEmptyQty' in stored.items[0], false);
  const after = await stockOf(businessA._id, productA._id);
  assert.equal(after.newQty, before.newQty - 1);
  assert.equal(after.emptyQty, before.emptyQty);
  const movements = await StockMovement.find({ businessId: businessA._id, sourceId: sale._id }).lean();
  assert.equal(movements.length, 1);
  assert.equal(movements[0].movementType, 'sale');

  // explicit zero behaves exactly like absent
  const zeroSale = await createSale(baseSale({
    invoiceNumber: `RET-ZERO-${Date.now()}`,
    items: [saleItem(productA._id, { quantity: 1, returnedEmptyQty: 0 })],
  }));
  assert.equal(zeroSale.items[0].returnedEmptyQty, undefined);
  const zeroMovements = await StockMovement.find({ businessId: businessA._id, sourceId: zeroSale._id }).lean();
  assert.equal(zeroMovements.length, 1);
});

test('idempotent replay of a sale with returns does not double-credit empties', async () => {
  const before = await stockOf(businessA._id, productA._id);
  const payload = baseSale({
    invoiceNumber: `RET-IDEM-${Date.now()}`,
    items: [saleItem(productA._id, { quantity: 1, returnedEmptyQty: 1 })],
    idempotencyKey: 'ret-idem-fixed',
  });
  const first = await createSale(payload);
  const replay = await createSale(payload);
  assert.equal(String(replay._id), String(first._id));
  const after = await stockOf(businessA._id, productA._id);
  assert.equal(after.newQty, before.newQty - 1);
  assert.equal(after.emptyQty, before.emptyQty + 1);
});

test('tenant isolation: B cannot sell A product with returns; B returns credit only B stock', async () => {
  await assert.rejects(
    createSale({
      businessId: businessB._id, actorId: actorB._id, invoiceNumber: `RET-X-${Date.now()}`,
      items: [saleItem(productA._id, { quantity: 1, returnedEmptyQty: 1 })], idempotencyKey: 'ret-cross-1',
    }),
    (e) => e.code === 'PRODUCT_NOT_FOUND',
  );

  const aBefore = await stockOf(businessA._id, productA._id);
  await createSale({
    businessId: businessB._id, actorId: actorB._id, invoiceNumber: `RET-B-${Date.now()}`,
    items: [saleItem(productB._id, { quantity: 2, returnedEmptyQty: 2 })], idempotencyKey: 'ret-b-1',
  });
  const bStock = await stockOf(businessB._id, productB._id);
  assert.equal(bStock.newQty, 2);
  assert.equal(bStock.emptyQty, 2);
  const aAfter = await stockOf(businessA._id, productA._id);
  assert.equal(aAfter.emptyQty, aBefore.emptyQty);
  assert.equal(aAfter.newQty, aBefore.newQty);

  const reportB = await getReport({ businessId: businessB._id, type: 'current-stock' });
  assert.equal(reportB.totals.emptyQty, 2);
});
