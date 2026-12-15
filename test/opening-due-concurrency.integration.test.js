import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { after, before, test } from 'node:test';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Customer from '../src/modules/customer.model.js';
import Payment from '../src/modules/payment.model.js';
import User from '../src/modules/user.model.js';
import { createCustomer, getCustomerDue, recordOpeningDuePayment, updateCustomer } from '../src/modules/customer.service.js';
import { assertTestDatabaseIsEmpty, connectTestDatabase, disconnectTestDatabase } from './support/test-database.js';

/**
 * Phase 2B Task 2 regression: opening-due (আগের বাকি) payment race.
 *
 * Before the fix, recordOpeningDuePayment checked the remaining balance and
 * then only inserted a Payment — no shared-document write — so two
 * concurrent payments with different idempotency keys both passed the check
 * and over-collected. The fix bumps the customer document inside the
 * transaction, serializing concurrent payments via WriteConflict +
 * withTransaction retry and a fresh remaining-balance recheck.
 */
let business; let actor;

const makeCustomer = (openingDuePoisha) => createCustomer({
  businessId: business._id, actorId: actor._id,
  name: `Race ${Math.random().toString(36).slice(2, 8)}`,
  openingDuePoisha,
});

const pay = (customerId, amountPoisha, idempotencyKey) => recordOpeningDuePayment({
  businessId: business._id, actorId: actor._id, customerId,
  amountPoisha, method: 'cash', idempotencyKey,
});

const openingPayments = (customerId) => Payment.find({
  businessId: business._id, sourceType: 'opening_due', customerId,
}).lean();

before(async () => {
  await connectTestDatabase();
  await assertTestDatabaseIsEmpty();
  const stamp = Date.now();
  business = await Business.create({ name: 'OpeningDueRace', slug: `odr-${stamp}`, status: 'active' });
  actor = await User.create({ name: 'Owner', email: `odr-${stamp}@example.test`, status: 'active' });
  await BusinessMember.create({ businessId: business._id, userId: actor._id, role: 'owner', status: 'active' });
  await Payment.syncIndexes(); // unique { businessId, idempotencyKey } backstop
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    const db = mongoose.connection.db;
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) if (!name.startsWith('system.')) await db.collection(name).deleteMany({});
  }
  await disconnectTestDatabase();
});

test('concurrent different-key payments cannot over-collect the opening due', async () => {
  const customer = await makeCustomer(50000); // ৫০০ টাকা আগের বাকি
  const stamp = Date.now();
  // Each payment alone equals the full remaining due; together they would
  // collect double. Exactly one may succeed, the other must fail cleanly.
  const results = await Promise.allSettled([
    pay(customer._id, 50000, `odr-a-${stamp}`),
    pay(customer._id, 50000, `odr-b-${stamp}`),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, `expected exactly one success, got ${JSON.stringify(results.map((r) => r.status))}`);
  assert.equal(rejected.length, 1);
  assert.ok(
    ['AMOUNT_EXCEEDS_OPENING_DUE', 'NO_OPENING_DUE'].includes(rejected[0].reason.code),
    `loser must fail cleanly, got code=${rejected[0].reason.code} message=${rejected[0].reason.message}`,
  );
  const rows = await openingPayments(customer._id);
  assert.equal(rows.length, 1);
  assert.equal(rows.reduce((sum, p) => sum + p.amount, 0), 50000);
  const due = await getCustomerDue({ businessId: business._id, customerId: customer._id });
  assert.equal(due.openingDueRemainingPoisha, 0);
});

test('concurrent same-key duplicate stays idempotent (one row, same payment)', async () => {
  const customer = await makeCustomer(50000);
  const key = `odr-same-${Date.now()}`;
  const [first, second] = await Promise.all([
    pay(customer._id, 20000, key),
    pay(customer._id, 20000, key),
  ]);
  assert.equal(String(first.payment._id), String(second.payment._id));
  assert.equal([first, second].filter((r) => r.idempotentReplay).length, 1);
  const rows = await openingPayments(customer._id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 20000);
});

test('concurrent different-key partials that both fit both succeed (serialized recheck)', async () => {
  const customer = await makeCustomer(50000);
  const stamp = Date.now();
  const [first, second] = await Promise.all([
    pay(customer._id, 20000, `odr-p1-${stamp}`),
    pay(customer._id, 20000, `odr-p2-${stamp}`),
  ]);
  assert.equal(first.idempotentReplay, false);
  assert.equal(second.idempotentReplay, false);
  const rows = await openingPayments(customer._id);
  assert.equal(rows.length, 2);
  assert.equal(rows.reduce((sum, p) => sum + p.amount, 0), 40000);
  const due = await getCustomerDue({ businessId: business._id, customerId: customer._id });
  assert.equal(due.openingDueRemainingPoisha, 10000);
});

test('same key with a different amount is still an idempotency conflict', async () => {
  const customer = await makeCustomer(50000);
  const key = `odr-conflict-${Date.now()}`;
  await pay(customer._id, 10000, key);
  await assert.rejects(pay(customer._id, 15000, key), (e) => e.code === 'IDEMPOTENCY_CONFLICT');
  const rows = await openingPayments(customer._id);
  assert.equal(rows.length, 1);
});

test('updateCustomer racing the opening-due __v bump retries instead of raw VersionError', async () => {
  const customer = await makeCustomer(50000);
  await pay(customer._id, 20000, `odr-edit-${Date.now()}`);
  // Deterministically reproduce the race: an opening-due payment bumps
  // __v between updateCustomer's load and its save(), so the first
  // save() throws Mongoose VersionError. The update must reload and
  // succeed; the Payment ledger and remaining due stay exact.
  const originalSave = Customer.prototype.save;
  let injected = false;
  Customer.prototype.save = async function patchedSave(...args) {
    if (!injected) {
      injected = true;
      await Customer.collection.updateOne({ _id: this._id }, { $inc: { __v: 1 } });
    }
    return originalSave.apply(this, args);
  };
  try {
    const updated = await updateCustomer({
      businessId: business._id, actorId: actor._id, customerId: customer._id,
      name: 'Edited During Payment',
    });
    assert.equal(updated.name, 'Edited During Payment');
  } finally {
    Customer.prototype.save = originalSave;
  }
  assert.ok(injected, 'the __v bump must actually have been injected');
  const rows = await openingPayments(customer._id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 20000);
  const due = await getCustomerDue({ businessId: business._id, customerId: customer._id });
  assert.equal(due.openingDueRemainingPoisha, 30000);
});

test('concurrent updateCustomer and opening-due payment both succeed, ledger exact', async () => {
  const customer = await makeCustomer(50000);
  const [updated] = await Promise.all([
    updateCustomer({
      businessId: business._id, actorId: actor._id, customerId: customer._id,
      name: 'Concurrent Edit',
    }),
    pay(customer._id, 20000, `odr-concurrent-edit-${Date.now()}`),
  ]);
  assert.equal(updated.name, 'Concurrent Edit');
  const rows = await openingPayments(customer._id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 20000);
  const due = await getCustomerDue({ businessId: business._id, customerId: customer._id });
  assert.equal(due.openingDueRemainingPoisha, 30000);
});
