/**
 * New Cylinder Sales Foundation (Phase 2 Step 5).
 *
 * NOT financial Sales Returns, NOT refunds, NOT customer advance allocation,
 * NOT multi-warehouse sales, NOT Supplier Returns/Purchase. No money is ever
 * returned or discounted by a return here.
 * Each sale line draws from ONE stock bucket chosen by its `source`
 * (`kind==='lpg_cylinder'` only): 'new' (default) decrements `Stock.newQty`;
 * 'refill' decrements `Stock.fullQty` — refilled cylinders received from the
 * plant. NOT empty/damaged/rejected. Atomic stock decrement no-negative +
 * append-only StockMovement + append-only customer Payment. Tenant-safe.
 * Reuses existing `Sale` + `Payment`; NO duplicate financial/payment abstraction.
 * `businessId` from verified auth; integer poisha; `inTransaction`; `runIdempotently`.
 * Dealer controls all selling prices; `Product` prices NEVER auto-modified.
 *
 * EXCHANGE EXTENSION: a sale line may record `returnedEmptyQty` — the EMPTY
 * cylinders the customer handed back with the sale. A return is recorded
 * against the line's own product, so brand + size always match the sold
 * cylinder by construction (the product's same-brand exchange rule); it can
 * never exceed the line quantity. Returned empties are credited to
 * `Stock.emptyQty` with an append-only `exchange`/`empty`/`in` movement in
 * the same transaction. Sales without returns are completely unchanged.
 * A typical exchange line is `source:'refill'` + `returnedEmptyQty === quantity`:
 * the customer hands back an empty and takes a refilled full cylinder.
 */
import mongoose from 'mongoose';
import Business from './business.model.js';
import BusinessMember from './business-member.model.js';
import Customer from './customer.model.js';
import Payment from './payment.model.js';
import Product from './product.model.js';
import Sale from './sale.model.js';
import Stock from './stock.model.js';
import StockMovement from './stock-movement.model.js';
import User from './user.model.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { withReceivedByName, withSoldByName } from './actor-names.js';
import { formatDocumentNumber, generateRequestHash, inTransaction, nextSequence, normalizeIdempotencyKey, requireObjectId, runIdempotently } from '../kernel/index.js';

const isPoisha = (value) => Number.isSafeInteger(value) && value >= 0;
const isPositiveInt = (value) => Number.isSafeInteger(value) && value >= 1;
const PAYMENT_METHODS = new Set(['cash', 'bkash', 'nagad', 'bank', 'other']); // Cash, bKash, Nagad, Bank, Others
const MAX = 1000;
// Per-line stock source: which Stock bucket a line draws from, the movement
// bucket recorded for it, the typed guard when that bucket is short, and the
// movement note. 'new' is the default and the historical behaviour.
const SOURCE_BUCKETS = Object.freeze({
  new: { stockField: 'newQty', movementBucket: 'new', guardCode: 'INSUFFICIENT_NEW_CYLINDER', guardMessage: 'Insufficient new-cylinder stock; sale would create negative stock.', note: 'New-cylinder sale.' },
  refill: { stockField: 'fullQty', movementBucket: 'full', guardCode: 'INSUFFICIENT_REFILL_CYLINDER', guardMessage: 'Insufficient refilled-cylinder stock; sale would create negative stock.', note: 'Refill (exchange) sale — refilled full cylinder.' },
});

const requireTenant = (businessId) => requireObjectId(businessId, 'business id');
const requireActor = async (actorId, businessId, session) => {
  const id = requireObjectId(actorId, 'actor id');
  const actor = await User.exists({ _id: id, status: 'active' }).session(session);
  const membership = await BusinessMember.exists({ businessId, userId: id, status: 'active' }).session(session);
  if (!actor || !membership) throw new NotFoundError('An active business member was not found.', 'ACTOR_NOT_FOUND');
  return id;
};
const requireActiveBusiness = async (businessId, session) => {
  const business = await Business.exists({ _id: businessId, status: 'active' }).session(session);
  if (!business) throw new NotFoundError('Active business was not found.', 'BUSINESS_NOT_FOUND');
};
const requireOwnedProduct = async (businessId, productId, session) => {
  const id = requireObjectId(productId, 'product id');
  const product = await Product.findOne({ _id: id, businessId }).select('_id kind status brand cylinderSizeKg nameEn nameBn businessId').session(session).lean();
  if (!product) throw new NotFoundError('Product not found.', 'PRODUCT_NOT_FOUND'); // cross-business => not-found
  if (product.kind !== 'lpg_cylinder' && product.kind !== 'accessory') {
    throw new ValidationError('Only LPG cylinders and accessories can be sold.', 'INVALID_PRODUCT_KIND');
  }
  if (product.status !== 'active') throw new ValidationError('Product is not active.', 'PRODUCT_INACTIVE');
  return product;
};
const requireOwnedCustomer = async (businessId, customerId, session) => {
  if (customerId === undefined || customerId === null || customerId === '') return null; // customer optional
  const id = requireObjectId(customerId, 'customer id');
  const customer = await Customer.findOne({ _id: id, businessId, status: 'active' }).select('_id').session(session).lean();
  if (!customer) throw new NotFoundError('Customer not found.', 'CUSTOMER_NOT_FOUND'); // cross-business => not-found
  return id;
};

const optionalString = (value, field, max = 120) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string.`, 'INVALID_STRING');
  const t = value.trim();
  if (t.length > max) throw new ValidationError(`${field} must be at most ${max} characters.`, 'STRING_TOO_LONG');
  return t === '' ? undefined : t;
};

const validateItems = (items) => {
  if (!Array.isArray(items) || items.length < 1) throw new ValidationError('A sale needs at least one item.', 'INVALID_ITEMS');
  return items.map((item) => {
    if (!item || typeof item !== 'object') throw new ValidationError('Invalid sale item.', 'INVALID_ITEMS');
    if (!isPositiveInt(item.quantity)) throw new ValidationError('item.quantity must be a positive whole number.', 'INVALID_QUANTITY');
    const unitSellingPricePoisha = item.unitSellingPricePoisha ?? item.unitPrice; // `unitPrice` alias preserved
    if (!isPoisha(unitSellingPricePoisha)) throw new ValidationError('item.unitSellingPricePoisha must be a non-negative whole number of poisha.', 'INVALID_UNIT_PRICE');
    // Optional exchange return of empties for THIS line's product only.
    let returnedEmptyQty = 0;
    if (item.returnedEmptyQty !== undefined && item.returnedEmptyQty !== null) {
      if (!Number.isSafeInteger(item.returnedEmptyQty) || item.returnedEmptyQty < 0) {
        throw new ValidationError('item.returnedEmptyQty must be a non-negative whole number.', 'INVALID_RETURNED_EMPTY_QTY');
      }
      if (item.returnedEmptyQty > item.quantity) {
        throw new ValidationError('item.returnedEmptyQty must not exceed item.quantity.', 'RETURNED_EMPTY_EXCEEDS_SOLD');
      }
      returnedEmptyQty = item.returnedEmptyQty;
    }
    // Stock source for this line: 'new' (default) or 'refill' (exchange sale
    // out of refilled full stock). Anything else is a typed client error.
    let source = 'new';
    if (item.source !== undefined && item.source !== null) {
      if (!Object.hasOwn(SOURCE_BUCKETS, item.source)) {
        throw new ValidationError('item.source must be "new" or "refill".', 'INVALID_SALE_SOURCE');
      }
      source = item.source;
    }
    return { productIdRaw: item.productId, quantity: item.quantity, unitPrice: unitSellingPricePoisha, returnedEmptyQty, source };
  });
};

/**
 * Create + post a Sale. Atomic; transaction-safe; idempotent.
 * Each line decrements its source bucket atomically `$gte`, no negative
 * ('new' → `Stock.newQty`, 'refill' → `Stock.fullQty`); append-only `sale`
 * movements record the bucket drawn (`stockBucket:'new'|'full'`,
 * `direction:'out'`). Any short line aborts the whole sale — no partial
 * stock changes. `Product` prices NOT changed.
 */
export const createSale = async ({
  businessId, customerId, actorId, invoiceNumber, saleDate, items,
  note, reference, idempotencyKey, session: providedSession,
} = {}) => {
  const tenantId = requireTenant(businessId);
  const actor = requireObjectId(actorId, 'actor id');
  const key = normalizeIdempotencyKey(idempotencyKey);
  // Invoice number is OPTIONAL: omitted (undefined/null) means the server
  // auto-generates one inside the transaction (INV-000001…). An explicitly
  // empty string is still a client error, exactly as before.
  let invoice = null;
  if (invoiceNumber !== undefined && invoiceNumber !== null) {
    if (typeof invoiceNumber !== 'string' || invoiceNumber.trim() === '') throw new ValidationError('A manual invoice number is required.', 'INVALID_INVOICE_NUMBER');
    invoice = invoiceNumber.trim();
    if (invoice.length > 64) throw new ValidationError('invoiceNumber must be at most 64 characters.', 'STRING_TOO_LONG');
  }
  const rawItems = validateItems(items);

  // `requestHash` FULL canonical payload; `note`/`reference` included.
  // `returnedEmptyQty` joins the hash ONLY when a return is present, so a
  // no-return payload hashes byte-identically to before the exchange extension.
  // Same precedent for `source`: it joins ONLY when 'refill', so a default
  // ('new') payload — absent or explicit — hashes exactly as before.
  const requestHash = generateRequestHash({
    businessId: tenantId, customerId: customerId ?? null, actorId: actor, invoiceNumber: invoice,
    saleDate: saleDate ? new Date(saleDate).toISOString() : null,
    items: rawItems.map((i) => ({
      productId: i.productIdRaw, quantity: i.quantity, unitSellingPricePoisha: i.unitPrice,
      ...(i.returnedEmptyQty > 0 ? { returnedEmptyQty: i.returnedEmptyQty } : {}),
      ...(i.source === 'refill' ? { source: i.source } : {}),
    })),
    note: note ?? null, reference: reference ?? null,
  });

  return runIdempotently({
    model: Sale,
    filter: { businessId: tenantId, idempotencyKey: key },
    requestHash,
    authorize: async () => { await requireActiveBusiness(tenantId, providedSession ?? null); await requireActor(actor, tenantId, providedSession ?? null); },
    work: async (session) => {
      const customer = await requireOwnedCustomer(tenantId, customerId, session);

      // validate products + capture snapshots (integer poisha; totals recomputed; no platform price)
      const items = [];
      let subtotal = 0;
      for (const raw of rawItems) {
        const product = await requireOwnedProduct(tenantId, raw.productIdRaw, session);
        const lineTotal = raw.quantity * raw.unitPrice;
        subtotal += lineTotal;
        if (product.kind === 'accessory') {
          // Ordinary product: no empty-cylinder exchange, no refill source.
          if (raw.returnedEmptyQty > 0) {
            throw new ValidationError('Accessories have no empty-cylinder return.', 'INVALID_RETURNED_EMPTY_QTY');
          }
          if (raw.source === 'refill') {
            throw new ValidationError('Accessories cannot be sold from refill stock.', 'INVALID_SALE_SOURCE');
          }
          items.push({
            productId: product._id, kind: 'accessory',
            name: product.nameBn || product.nameEn || 'Accessory',
            quantity: raw.quantity, unitPrice: raw.unitPrice, lineTotal,
            source: 'new',
          });
          continue;
        }
        items.push({
          productId: product._id, kind: 'lpg_cylinder', brand: product.brand, cylinderSizeKg: product.cylinderSizeKg,
          quantity: raw.quantity, unitPrice: raw.unitPrice, lineTotal,
          // Stock source snapshot ('new' default; schema default also fills it).
          source: raw.source,
          // Stored ONLY when a return happened; absent otherwise (unchanged shape).
          ...(raw.returnedEmptyQty > 0 ? { returnedEmptyQty: raw.returnedEmptyQty } : {}),
        });
      }
      if (!Number.isSafeInteger(subtotal)) throw new ValidationError('Sale total exceeds safe integer poisha.', 'AMOUNT_TOO_LARGE');
      const total = subtotal; // no discount in this step

      const finalInvoice = invoice ?? formatDocumentNumber('INV', await nextSequence(tenantId, 'sale-invoice', session));
      const [sale] = await Sale.create([{
        businessId: tenantId, customerId: customer, invoiceNumber: finalInvoice, saleDate: saleDate ? new Date(saleDate) : undefined,
        // A zero-total sale (e.g. a free replacement cylinder) owes
        // nothing: it is born `paid` with due 0, never `unpaid`.
        items, subtotal, discount: 0, total, paidAmount: 0, dueAmount: total, status: total === 0 ? 'paid' : 'unpaid',
        note: optionalString(note, 'note', MAX), reference: optionalString(reference, 'reference', 120),
        createdBy: actor, idempotencyKey: key, requestHash,
      }], { session, ordered: true });

      // ---- atomic per-line stock decrement (no-negative), bucket per source ----
      const movementGroupId = new mongoose.Types.ObjectId();
      const movements = [];
      for (const item of sale.items) {
        if (item.kind === 'accessory') {
          const accessoryUpdate = await Stock.updateOne(
            { businessId: tenantId, productId: item.productId, warehouseId: null, accessoryQty: { $gte: item.quantity } },
            { $inc: { accessoryQty: -item.quantity, version: 1 } },
            { session, runValidators: true },
          );
          if (accessoryUpdate.matchedCount !== 1) {
            throw new ConflictError('Insufficient accessory stock; sale would create negative stock.', 'INSUFFICIENT_ACCESSORY_STOCK');
          }
          movements.push({
            businessId: tenantId, productId: item.productId, warehouseId: null,
            movementType: 'sale', quantity: item.quantity, stockBucket: 'accessory', direction: 'out',
            sourceType: 'sale', sourceId: sale._id, sourceLineId: item._id, movementGroupId,
            reference: optionalString(reference, 'reference', 120), note: 'Accessory sale.', createdBy: actor, idempotencyKey: `${key}#sale:${item._id}`,
          });
          continue;
        }
        // Historical/absent source reads as 'new' (the default bucket).
        const bucket = SOURCE_BUCKETS[item.source ?? 'new'] ?? SOURCE_BUCKETS.new;
        const stockUpdate = await Stock.updateOne(
          { businessId: tenantId, productId: item.productId, warehouseId: null, [bucket.stockField]: { $gte: item.quantity } },
          { $inc: { [bucket.stockField]: -item.quantity, version: 1 } },
          { session, runValidators: true },
        );
        if (stockUpdate.matchedCount !== 1) {
          throw new ConflictError(bucket.guardMessage, bucket.guardCode);
        }
        movements.push({
          businessId: tenantId, productId: item.productId, warehouseId: null,
          movementType: 'sale', quantity: item.quantity, stockBucket: bucket.movementBucket, direction: 'out',
          sourceType: 'sale', sourceId: sale._id, sourceLineId: item._id, movementGroupId,
          reference: optionalString(reference, 'reference', 120), note: bucket.note, createdBy: actor, idempotencyKey: `${key}#sale:${item._id}`,
        });

        // ---- exchange return: credit RETURNED EMPTIES of this line's own
        // product (same brand + size by construction) to `emptyQty`. The
        // stock row necessarily exists — the decrement above just matched it.
        if (item.returnedEmptyQty > 0) {
          const returnUpdate = await Stock.updateOne(
            { businessId: tenantId, productId: item.productId, warehouseId: null },
            { $inc: { emptyQty: item.returnedEmptyQty, version: 1 } },
            { session, runValidators: true },
          );
          if (returnUpdate.matchedCount !== 1) {
            throw new ConflictError('Stock row missing for returned empties.', 'STOCK_NOT_FOUND');
          }
          movements.push({
            businessId: tenantId, productId: item.productId, warehouseId: null,
            movementType: 'exchange', quantity: item.returnedEmptyQty, stockBucket: 'empty', direction: 'in',
            sourceType: 'sale', sourceId: sale._id, sourceLineId: item._id, movementGroupId,
            reference: optionalString(reference, 'reference', 120), note: 'Empty cylinder returned on sale (exchange).', createdBy: actor, idempotencyKey: `${key}#exchange:${item._id}`,
          });
        }
      }
      if (movements.length > 0) await StockMovement.create(movements, { session, ordered: true });
      return sale;
    },
    session: providedSession,
  });
};

const sumSalePaid = async (businessId, saleId, session) => {
  const rows = await Payment.find({ businessId, saleId }).select('amount').session(session ?? null).lean();
  return rows.reduce((sum, row) => sum + row.amount, 0);
};

/**
 * Record a customer sale payment. Append-only `Payment`. Full/partial/multiple.
 * No overpayment. Idempotent. Recompute `Sale.paidAmount/dueAmount/status`.
 */
export const recordSalePayment = async ({
  businessId, saleId, actorId, amountPoisha, method, paidAt, reference, note, idempotencyKey, session: providedSession,
} = {}) => {
  const tenantId = requireTenant(businessId);
  const sale = requireObjectId(saleId, 'sale id');
  const actor = requireObjectId(actorId, 'actor id');
  const key = normalizeIdempotencyKey(idempotencyKey);
  if (!isPositiveInt(amountPoisha)) throw new ValidationError('amountPoisha must be a positive whole number of poisha.', 'INVALID_AMOUNT');
  if (!PAYMENT_METHODS.has(method)) throw new ValidationError('method must be one of: cash, bkash, nagad, bank, other.', 'INVALID_METHOD');

  const requestHash = generateRequestHash({ businessId: tenantId, saleId: sale, paidBy: actor, amountPoisha, method, paidAt: paidAt ? new Date(paidAt).toISOString() : null, reference: reference ?? null, note: note ?? null });

  return runIdempotently({
    model: Payment,
    filter: { businessId: tenantId, idempotencyKey: key },
    requestHash,
    authorize: async () => { await requireActiveBusiness(tenantId, providedSession ?? null); await requireActor(actor, tenantId, providedSession ?? null); },
    work: async (session) => {
      const saleDoc = await Sale.findOne({ _id: sale, businessId: tenantId }).session(session);
      if (!saleDoc) throw new NotFoundError('Sale not found.', 'SALE_NOT_FOUND'); // cross-business => not-found

      const paidSoFar = await sumSalePaid(tenantId, sale, session);
      const total = saleDoc.total;
      if (paidSoFar + amountPoisha > total) throw new ConflictError('Payment exceeds amount due.', 'PAID_EXCEEDS_TOTAL');

      const [payment] = await Payment.create([{
        businessId: tenantId, saleId: sale, customerId: saleDoc.customerId ?? undefined, amount: amountPoisha, method,
        reference: optionalString(reference, 'reference', 120), note: optionalString(note, 'note', MAX), receivedBy: actor, paidAt: paidAt ? new Date(paidAt) : new Date(),
        idempotencyKey: key, requestHash,
      }], { session, ordered: true });

      const totalPaid = paidSoFar + amountPoisha;
      const dueAmount = total - totalPaid;
      const status = totalPaid >= total ? 'paid' : (totalPaid > 0 ? 'partially_paid' : 'unpaid');
      // atomic cache update (not `save`/`__v`); append-only `Payment` is source of truth; no auto-repair; concurrent `WriteConflict` retried by `withTransaction`.
      await Sale.updateOne({ _id: sale, businessId: tenantId }, { $set: { paidAmount: totalPaid, dueAmount, status } }, { session });
      return payment;
    },
    session: providedSession,
  });
};

// ---------- reads (tenant-safe) ----------

/**
 * Add `customerName` / `customerPhone` to lean sale rows with ONE bounded
 * tenant-scoped $in lookup over the rows' own customer ids, so clients
 * never need a separate id→name map (and never fetch every customer just
 * to label a page of sales). Walk-in sales (no customer) and ids that do
 * not resolve inside this tenant read as `null`, never invented.
 */
const withCustomerName = async (businessId, sales, session) => {
  const ids = [...new Set(sales.map((s) => s.customerId).filter(Boolean).map(String))];
  const customers = ids.length
    ? await Customer.find({ businessId, _id: { $in: ids } })
      .select('name phone mobile').session(session ?? null).lean()
    : [];
  const byId = new Map(customers.map((c) => [String(c._id), c]));
  return sales.map((sale) => {
    const customer = sale.customerId ? byId.get(String(sale.customerId)) : null;
    return {
      ...sale,
      customerName: customer?.name ?? null,
      customerPhone: customer ? (customer.mobile ?? customer.phone ?? null) : null,
    };
  });
};

export const getSale = async (saleId, businessId, { session } = {}) => {
  if (!mongoose.isValidObjectId(saleId)) throw new NotFoundError('Sale not found.', 'SALE_NOT_FOUND');
  const tenantId = requireTenant(businessId);
  const sale = await Sale.findOne({ _id: saleId, businessId: tenantId }).session(session ?? null).lean();
  if (!sale) throw new NotFoundError('Sale not found.', 'SALE_NOT_FOUND');
  const [withName] = await withCustomerName(tenantId, await withSoldByName([sale], session), session);
  return withName;
};

export const listSales = async ({ businessId, customerId, status, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const filter = { businessId: tenantId };
  if (customerId) filter.customerId = requireObjectId(customerId, 'customer id');
  if (status) filter.status = status;
  const sales = await Sale.find(filter).sort({ saleDate: -1 }).session(session ?? null).lean();
  return withCustomerName(tenantId, await withSoldByName(sales, session), session);
};

export const getSalePayments = async (saleId, businessId, { session } = {}) => {
  const sale = await getSale(saleId, businessId, { session });
  const payments = await Payment.find({ businessId, saleId: sale._id }).sort({ createdAt: 1 }).session(session ?? null).lean();
  return withReceivedByName(payments, session);
};

export const getSaleDue = async (saleId, businessId, { session } = {}) => {
  const sale = await getSale(saleId, businessId, { session });
  return { saleId: sale._id, total: sale.total, paidAmount: sale.paidAmount, dueAmount: sale.dueAmount, status: sale.status };
};

/** Read-only reconciliation of `Sale` payment cache vs append-only `Payment`. No auto-repair. */
export const reconcileSalePayment = async ({ businessId, saleId, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const saleDoc = await Sale.findOne({ _id: requireObjectId(saleId, 'sale id'), businessId: tenantId }).session(session ?? null).lean();
  if (!saleDoc) throw new NotFoundError('Sale not found.', 'SALE_NOT_FOUND');
  const paid = await sumSalePaid(tenantId, saleDoc._id, session);
  const total = saleDoc.total;
  const recomputed = { paidAmount: paid, dueAmount: total - paid, status: paid >= total ? 'paid' : (paid > 0 ? 'partially_paid' : 'unpaid') };
  const stored = { paidAmount: saleDoc.paidAmount, dueAmount: saleDoc.dueAmount, status: saleDoc.status };
  const matches = stored.paidAmount === recomputed.paidAmount && stored.dueAmount === recomputed.dueAmount && stored.status === recomputed.status && paid <= total;
  return { saleId: saleDoc._id, total, stored, recomputed, matches, paid };
};

/**
 * Read-only reconciliation of SALE stock deductions. `Sale` new-cylinder sales
 * decrement `Stock.newQty`; verify against append-only `StockMovement`
 * `movementType='sale'`, `stockBucket='new'`, `direction='out'`, `sourceType='sale'`,
 * scoped by business + product. NOT full/empty/damaged/rejected. No auto-repair,
 * backfill, or ledger mutation.
 */
export const reconcileSaleStock = async ({ businessId, productId, session } = {}) => {
  const tenantId = requireTenant(businessId);
  const product = requireObjectId(productId, 'product id');
  const owned = await Product.exists({ _id: product, businessId: tenantId }).session(session ?? null);
  if (!owned) throw new NotFoundError('Product not found.', 'PRODUCT_NOT_FOUND'); // cross-business => not-found

  const stock = await Stock.findOne({ businessId: tenantId, productId: product, warehouseId: null }).session(session ?? null).lean();
  const storedNewQty = stock?.newQty ?? 0;

  const saleMovements = await StockMovement.find({
    businessId: tenantId, productId: product, movementType: 'sale', stockBucket: 'new', sourceType: 'sale', warehouseId: null,
  }).session(session ?? null).lean();

  let recomputedSaleDeduction = 0; // total new-cylinders sold out via append-only sale ledger
  let unreconciled = 0;
  for (const movement of saleMovements) {
    if (movement.direction !== 'out') { unreconciled += 1; continue; }
    recomputedSaleDeduction += movement.quantity;
  }

  // sale-only view; `matches` requires no unreconciled sale movements and non-negative recomputed
  const saleView = { recomputedSaleDeduction, saleMovements: saleMovements.length, unreconciledMovements: unreconciled };
  return {
    businessId: tenantId, productId: product,
    storedNewQty, ...saleView, stock: stock ?? null,
    // `newQty` itself depends on purchases/opening too; see reconcileNewCylinderStock for full balance match.
    matchesSaleLedger: unreconciled === 0,
  };
};
