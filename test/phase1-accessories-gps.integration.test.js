import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Customer from '../src/modules/customer.model.js';
import { createCustomer, getCustomerCustody, updateCustomer } from '../src/modules/customer.service.js';
import { createProduct } from '../src/modules/catalog.service.js';
import { applyManualAdjustment } from '../src/modules/inventory.service.js';
import Product from '../src/modules/product.model.js';
import Sale from '../src/modules/sale.model.js';
import { createSale } from '../src/modules/sale.service.js';
import Stock from '../src/modules/stock.model.js';
import StockMovement from '../src/modules/stock-movement.model.js';
import User from '../src/modules/user.model.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * Phase 1: customer GPS location, accessory sales, auto invoice numbers.
 * Accessories are ordinary products: no empty return, no refill source,
 * own stock bucket; cylinder custody must ignore them.
 */
let business; let actor; let cylinder; let regulator;

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  business = await Business.create({ name: 'P1', slug: `p1-${Date.now()}`, status: 'active' });
  actor = await User.create({ name: 'P1', email: `p1-${Date.now()}@example.test`, status: 'active' });
  await BusinessMember.create([{ businessId: business._id, userId: actor._id, role: 'owner', status: 'active' }]);
  cylinder = await Product.create({
    businessId: business._id, brand: 'beximco', cylinderSizeKg: 12,
    purchasePrice: 100000, sellingPrice: 145000, status: 'active', kind: 'lpg_cylinder',
  });
  await Stock.create({
    businessId: business._id, productId: cylinder._id, warehouseId: null,
    fullQty: 5, emptyQty: 0, damagedQty: 0, rejectedQty: 0, newQty: 5,
  });
  for (const M of [Sale, Stock, StockMovement, Product, Customer]) await M.syncIndexes();
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    const db = mongoose.connection.db;
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

test('customer GPS location: save, update, clear, reject junk', async () => {
  const customer = await createCustomer({
    businessId: business._id, actorId: actor._id, name: 'GPS Shop',
    location: { lat: 22.3569, lng: 91.7832 },
  });
  assert.equal(customer.location.lat, 22.3569);

  const withLink = await updateCustomer({
    businessId: business._id, actorId: actor._id, customerId: customer._id,
    location: { mapsUrl: 'https://maps.app.goo.gl/example' },
  });
  assert.equal(withLink.location.mapsUrl, 'https://maps.app.goo.gl/example');
  assert.equal(withLink.location.lat, undefined);

  const cleared = await updateCustomer({
    businessId: business._id, actorId: actor._id, customerId: customer._id, location: null,
  });
  assert.equal(cleared.location, undefined);

  await assert.rejects(
    createCustomer({ businessId: business._id, actorId: actor._id, name: 'Bad', location: { lat: 999, lng: 1 } }),
    (e) => e.code === 'INVALID_LOCATION',
  );
  await assert.rejects(
    createCustomer({ businessId: business._id, actorId: actor._id, name: 'Bad2', location: { mapsUrl: 'javascript:alert(1)' } }),
    (e) => e.code === 'INVALID_LOCATION',
  );
});

test('accessory product + stock-in + sale with auto invoice; custody ignores it', async () => {
  regulator = await createProduct({
    businessId: business._id, kind: 'accessory', nameBn: 'রেগুলেটর', nameEn: 'Regulator',
    purchasePrice: 25000, sellingPrice: 40000,
  });
  assert.equal(regulator.brand, undefined);

  await assert.rejects(
    createProduct({
      businessId: business._id, kind: 'accessory', nameEn: 'regulator',
      purchasePrice: 1, sellingPrice: 2,
    }),
    (e) => e.code === 'DUPLICATE_PRODUCT',
  );

  await applyManualAdjustment({
    businessId: business._id, productId: regulator._id, actorId: actor._id,
    bucket: 'accessory', delta: 10, reason: 'opening stock', idempotencyKey: `p1-open-${Date.now()}`,
  });

  const customer = await createCustomer({ businessId: business._id, actorId: actor._id, name: 'Buyer' });
  const sale = await createSale({
    businessId: business._id, actorId: actor._id, customerId: customer._id,
    // no invoiceNumber: server auto-generates
    items: [
      { productId: String(cylinder._id), quantity: 1, unitSellingPricePoisha: 145000, source: 'refill', returnedEmptyQty: 1 },
      { productId: String(regulator._id), quantity: 2, unitSellingPricePoisha: 40000 },
    ],
    idempotencyKey: `p1-sale-${Date.now()}`,
  });
  assert.match(sale.invoiceNumber, /^INV-\d{6}$/);
  assert.equal(sale.total, 145000 + 80000);
  const accessoryLine = sale.items.find((i) => i.kind === 'accessory');
  assert.equal(accessoryLine.name, 'রেগুলেটর');
  assert.equal(accessoryLine.brand, undefined);

  const stock = await Stock.findOne({ businessId: business._id, productId: regulator._id, warehouseId: null }).lean();
  assert.equal(stock.accessoryQty, 8);

  const custody = await getCustomerCustody({ businessId: business._id, customerId: customer._id });
  assert.equal(custody.totalOut, 0); // 1 refill out, 1 empty back; accessories never count

  // Accessory guards: no empty return, no refill source, no oversell.
  await assert.rejects(createSale({
    businessId: business._id, actorId: actor._id,
    items: [{ productId: String(regulator._id), quantity: 1, unitSellingPricePoisha: 40000, returnedEmptyQty: 1 }],
    idempotencyKey: `p1-bad1-${Date.now()}`,
  }), (e) => e.code === 'INVALID_RETURNED_EMPTY_QTY');
  await assert.rejects(createSale({
    businessId: business._id, actorId: actor._id,
    items: [{ productId: String(regulator._id), quantity: 99, unitSellingPricePoisha: 40000 }],
    idempotencyKey: `p1-bad2-${Date.now()}`,
  }), (e) => e.code === 'INSUFFICIENT_ACCESSORY_STOCK');
  // Explicit empty invoice string stays invalid (historical behaviour).
  await assert.rejects(createSale({
    businessId: business._id, actorId: actor._id, invoiceNumber: '',
    items: [{ productId: String(regulator._id), quantity: 1, unitSellingPricePoisha: 40000 }],
    idempotencyKey: `p1-bad3-${Date.now()}`,
  }), (e) => e.code === 'INVALID_INVOICE_NUMBER');
});
