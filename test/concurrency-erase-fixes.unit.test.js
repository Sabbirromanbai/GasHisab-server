import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { test } from 'node:test';
import Business from '../src/modules/business.model.js';
import BusinessMember from '../src/modules/business-member.model.js';
import Customer from '../src/modules/customer.model.js';
import User from '../src/modules/user.model.js';
import { verificationPurgeFilter, withWriteConflictRetry } from '../src/modules/admin.service.js';
import { updateCustomer } from '../src/modules/customer.service.js';

/**
 * Regression coverage for three verification gaps (no database):
 *  3. Dealer erase must purge Better Auth verification rows in their
 *     real shape — `reset-password:<token>` identifier, owner userId
 *     in `value` — not only the old email-keyed shape.
 *  4. updateCustomer racing an opening-due payment's `__v` bump threw
 *     a raw Mongoose VersionError (500); it must reload/retry and end
 *     in a clean 409 only if contention persists.
 *  5. Restore/delete racing a large erase transaction leaked raw
 *     Mongo WriteConflict 112 (500) after immediate retries; it must
 *     back off and end in a clean, retryable 409.
 */

// ---------- 3. verification purge filter ----------

test('verificationPurgeFilter matches reset/delete tokens by owner value, plus legacy email rows', () => {
  const userId = new mongoose.Types.ObjectId();
  const filter = verificationPurgeFilter({ userId, email: 'Dealer@Example.test' });
  assert.equal(filter.$or.length, 3);

  const [reset, deleteAccount, email] = filter.$or;
  // Better Auth password.mjs: identifier `reset-password:<token>`, value user.id (string).
  assert.deepEqual(reset.identifier, { $regex: '^reset-password:' });
  assert.equal(reset.value.$in[0], String(userId));
  assert.equal(String(reset.value.$in[1]), String(userId), 'ObjectId value shape also matched');
  // Better Auth update-user.mjs: identifier `delete-account-<token>`, value user.id.
  assert.deepEqual(deleteAccount.identifier, { $regex: '^delete-account-' });
  assert.equal(deleteAccount.value.$in[0], String(userId));
  // Legacy email-keyed rows stay covered, case-insensitively by stored form.
  assert.deepEqual(email, { identifier: { $in: ['Dealer@Example.test', 'dealer@example.test'] } });
});

test('verificationPurgeFilter still purges token rows when the user has no email', () => {
  const userId = new mongoose.Types.ObjectId();
  for (const email of [undefined, null, '']) {
    const filter = verificationPurgeFilter({ userId, email });
    assert.equal(filter.$or.length, 2);
    assert.ok(filter.$or.every((clause) => clause.value.$in[0] === String(userId)));
  }
});

// ---------- 5. WriteConflict retry ----------

const writeConflict = () => Object.assign(new Error('WriteConflict'), { code: 112 });

test('withWriteConflictRetry backs off through conflicts and then succeeds', async () => {
  const sleeps = [];
  let attempts = 0;
  const result = await withWriteConflictRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw writeConflict();
    return 'restored';
  }, { delays: [50, 100, 200], sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(result, 'restored');
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [50, 100]);
});

test('withWriteConflictRetry exhaustion is a clean 409, never raw 112', async () => {
  let attempts = 0;
  await assert.rejects(
    withWriteConflictRetry(async () => { attempts += 1; throw writeConflict(); }, {
      code: 'DEALER_ERASE_IN_PROGRESS',
      message: 'This dealer is being permanently erased and cannot be restored.',
      delays: [1, 1],
      sleep: async () => {},
    }),
    (error) => error.status === 409 && error.code === 'DEALER_ERASE_IN_PROGRESS',
  );
  assert.equal(attempts, 3, 'initial attempt plus one per delay');
});

test('withWriteConflictRetry does not retry non-WriteConflict errors', async () => {
  let attempts = 0;
  await assert.rejects(
    withWriteConflictRetry(async () => { attempts += 1; throw new Error('boom'); }, {
      delays: [1, 1], sleep: async () => {},
    }),
    /boom/,
  );
  assert.equal(attempts, 1);
});

// ---------- 4. updateCustomer VersionError retry ----------

const versionError = () => Object.assign(
  new Error('No matching document found for id "x" version 0'),
  { name: 'VersionError' },
);

/** Stub the model statics updateCustomer touches; restore afterwards. */
const stubCustomerModels = (t, loadDoc) => {
  const originals = {
    businessExists: Business.exists,
    userExists: User.exists,
    memberExists: BusinessMember.exists,
    customerFindOne: Customer.findOne,
  };
  Business.exists = async () => ({ _id: new mongoose.Types.ObjectId() });
  User.exists = async () => ({ _id: new mongoose.Types.ObjectId() });
  BusinessMember.exists = async () => ({ _id: new mongoose.Types.ObjectId() });
  Customer.findOne = (query) => (query.$or
    // assertNoDuplicateMobile chain
    ? { select: () => ({ lean: async () => null }) }
    : loadDoc());
  t.after(() => {
    Business.exists = originals.businessExists;
    User.exists = originals.userExists;
    BusinessMember.exists = originals.memberExists;
    Customer.findOne = originals.customerFindOne;
  });
};

const updateArgs = () => ({
  businessId: new mongoose.Types.ObjectId(),
  actorId: new mongoose.Types.ObjectId(),
  customerId: new mongoose.Types.ObjectId(),
  name: 'Renamed Customer',
});

test('updateCustomer reloads and reapplies after a VersionError, preserving concurrent fields', async (t) => {
  let loads = 0;
  stubCustomerModels(t, () => {
    loads += 1;
    // First load is the stale copy (an opening-due payment bumps __v
    // before save); the reload sees a concurrent notes edit that the
    // retry must not clobber, since only `name` was requested.
    const doc = {
      name: 'Old Name',
      mobile: '01700000000',
      notes: loads === 1 ? 'old notes' : 'concurrent notes',
      save: async () => { if (loads === 1) throw versionError(); return doc; },
    };
    return doc;
  });
  const updated = await updateCustomer(updateArgs());
  assert.equal(loads, 2, 'exactly one reload after the VersionError');
  assert.equal(updated.name, 'Renamed Customer');
  assert.equal(updated.notes, 'concurrent notes', 'unrequested concurrent edit preserved');
});

test('updateCustomer persistent VersionError ends in a clean 409', async (t) => {
  let loads = 0;
  stubCustomerModels(t, () => {
    loads += 1;
    return {
      name: 'Old Name',
      mobile: '01700000000',
      save: async () => { throw versionError(); },
    };
  });
  await assert.rejects(
    updateCustomer(updateArgs()),
    (error) => error.status === 409 && error.code === 'CUSTOMER_UPDATE_CONFLICT',
  );
  assert.equal(loads, 4, 'initial attempt plus three retries');
});

test('updateCustomer does not retry non-VersionError save failures', async (t) => {
  let loads = 0;
  stubCustomerModels(t, () => {
    loads += 1;
    return {
      name: 'Old Name',
      mobile: '01700000000',
      save: async () => { throw new Error('disk on fire'); },
    };
  });
  await assert.rejects(updateCustomer(updateArgs()), /disk on fire/);
  assert.equal(loads, 1);
});
