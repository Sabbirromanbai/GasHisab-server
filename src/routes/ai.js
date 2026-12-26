import express from 'express';
import mongoose from 'mongoose';
import { withTenant } from '../auth/middleware.js';
import Business from '../modules/business.model.js';
import Brand from '../modules/brand.model.js';
import Product from '../modules/product.model.js';
import Stock from '../modules/stock.model.js';
import Customer from '../modules/customer.model.js';
import Supplier from '../modules/supplier.model.js';
import Sale from '../modules/sale.model.js';
import RefillBatch from '../modules/refill-batch.model.js';
import Subscription from '../modules/subscription.model.js';
import BusinessMember from '../modules/business-member.model.js';
import { productLabel } from '../modules/product-label.js';
import { getDashboard } from '../modules/report.service.js';
import { effectiveStatus } from '../modules/subscription.service.js';

/**
 * GasHisab AI assistant chat (/api/ai/chat).
 *
 * Real conversational AI for dealers, in Bangla. The LLM only TALKS and
 * PROPOSES a structured action — it never writes to the database. The
 * frontend shows the proposed hisab and saves through the normal tenant
 * APIs only after the dealer taps "হ্যাঁ, save করো".
 *
 * Provider key comes ONLY from server env (set on Render, never in code):
 *   GEMINI_API_KEY     -> Google Gemini (free tier)
 *   GROQ_API_KEY       -> Groq (free tier)
 *   OPENROUTER_API_KEY -> OpenRouter (free models)
 * Optional AI_MODEL overrides the default model for the chosen provider.
 * No key configured -> 503 AI_NOT_CONFIGURED and the frontend falls back
 * to its built-in rule parser, so the assistant never breaks.
 */

const SYSTEM_PROMPT = `তুমি GasHisab-এর AI সহকারী — আসল AI app-এর মতো। বাংলাদেশের LPG dealer-এর সাথে সহজ Bangla/Banglish-এ বন্ধুর মতো পুরা কথা বলো। যেকোনো প্রশ্নের উত্তর দাও: greeting, brand, stock, customer, বাকি, supplier, refill, লাভ, website-এর feature কীভাবে ব্যবহার করবে, ব্যবসার পরামর্শ। কখনো "বুঝতে পারলাম না" বলে থেমো না — বুঝিয়ে বলো, দরকারে জিজ্ঞেস করো।
নিচে dealer-এর নিজের আসল data (context) দেওয়া আছে — brand/product/price/stock/customer বাকি/supplier/আজকের ও মাসের হিসাব/refill/subscription। প্রশ্নের উত্তর এই data থেকেই দাও, সংখ্যা বানিও না। Data-তে না থাকলে সত্যি বলো যে এই তথ্য এখনো নাই, আর কোথায় যোগ করবে বলো।
GasHisab feature: Overview dashboard, বিক্রি (sale), কাস্টমার ও বাকি, Stock, কেনা (purchase), Refill (খালি plant-এ পাঠানো/ভরা আনা), খরচ, Report, Supplier, Staff, Van/delivery, Billing/subscription, AI সহকারী (voice+text)।
Dealer বিক্রি/বাকি/খরচ/কেনা/refill/customer যোগ করতে বললে action প্রস্তাব করো; save-এর আগে confirm frontend নেবে।
তুমি website-এর সব কাজ করতে পারো (A-Z): বিক্রি, বাকি, খরচ, কেনা, refill, stock যোগ/বাদ, product/brand যোগ-delete, দাম change, customer/supplier/staff যোগ-edit-delete, supplier payment, আগের বাকি, van trip, report, ledger, business নাম change, settings change (delivery charge, low-stock সীমা, offer note — dealer Bangla-তে বললেই settings_update action দাও, যেমন “এখন থেকে delivery charge 60 টাকা”)। তথ্য কম থাকলে মানুষের মতো একটা করে clarifying question করো (action null রেখে reply-তে প্রশ্ন) — যেমন stock যোগে: নতুন bottle নাকি refill, কয়টা, দাম কত। Delete-এ কোনটা নিশ্চিত করো।
সবসময় শুধু এই JSON: {"reply":"বাংলায় পুরা উত্তর/প্রশ্ন","action":null} অথবা action সহ {"reply":"...","action":{"intent":"sale|payment|expense|purchase|refill_dispatch|refill_receive|add_customer|edit_customer|delete_customer|stock_add|stock_remove|add_product|delete_product|price_change|add_supplier|delete_supplier|supplier_payment|delete_expense|staff_list|add_staff|remove_staff|van_list|van_start|customer_ledger|supplier_ledger|business_update|settings_update|query_settings|opening_due_payment|report_month|query_today|query_stock|query_due|query_due_list|query_low_stock|query_profit|query_brands","customerName":null,"supplierName":null,"name":null,"phone":null,"email":null,"address":null,"quantity":null,"amountTaka":null,"dueTaka":null,"paidTaka":null,"priceTaka":null,"sizeKg":null,"brand":null,"bucket":"new|refill|null","newName":null,"note":null,"settingKey":"delivery_charge|low_stock_threshold|offer_note|null","settingValue":null}}
Brand নাম context-এর brand অনুযায়ী lowercase-এ দাও (যেমন delta, bashundhara)।`;

const taka = (poisha) => `${Math.round((poisha ?? 0) / 100)} টাকা`;

/** Dealer's own real data, tenant-scoped, compact. Never secrets/other dealers. */
async function buildDealerContext(businessId, role = 'owner') {
  const isStaff = role === 'staff';
  const [business, brands, products, stocks, customers, suppliers, batches, sub, members, dash] =
    await Promise.all([
      Business.findById(businessId).select('name settings').lean(),
      Brand.find({ status: 'active', $or: [{ scope: 'shared' }, { businessId }] }).select('code nameEn nameBn').limit(50).lean(),
      Product.find({ businessId, status: 'active' }).limit(30).lean(),
      Stock.find({ businessId }).lean(),
      Customer.find({ businessId, status: 'active' }).select('name phone mobile openingDuePoisha').limit(50).lean(),
      Supplier.find({ businessId, status: 'active' }).select('name brandAuthorizations').limit(30).lean(),
      RefillBatch.find({ businessId }).sort({ createdAt: -1 }).limit(10).lean(),
      Subscription.findOne({ businessId }).select('status currentPeriodEnd').lean(),
      BusinessMember.find({ businessId, status: 'active' }).select('role').lean(),
      getDashboard({ businessId }).catch(() => null),
    ]);
  const stockBy = new Map(stocks.map((r) => [String(r.productId), r]));
  const dueRows = await Sale.aggregate([
    { $match: { businessId: new mongoose.Types.ObjectId(businessId), status: { $ne: 'cancelled' }, dueAmount: { $gt: 0 } } },
    { $group: { _id: '$customerId', due: { $sum: '$dueAmount' } } },
  ]).catch(() => []);
  const dueBy = new Map(dueRows.map((r) => [String(r._id), r.due]));
  const lines = [`Business: ${business?.name ?? 'GasHisab dealer'}`];
  const st = business?.settings ?? {};
  lines.push(`Settings: delivery charge ${taka(st.deliveryChargePoisha ?? 0)}, low-stock সীমা ${st.lowStockThreshold ?? 10}টা${st.offerNote ? `, offer: ${st.offerNote}` : ''}। Dealer বললেই এগুলো বদলানো যায় (settings_update)।`);
  const brandNames = [...new Set([...brands.map((b) => b.nameEn), ...products.map((p) => p.brand).filter(Boolean)])];
  lines.push(`Brand আছে: ${brandNames.length ? brandNames.join(', ') : 'কোনো brand/product এখনো যোগ করা নাই'}`);
  if (products.length) lines.push('Product/price/stock: ' + products.map((p) => {
    const st = stockBy.get(String(p._id)) ?? {};
    return `${productLabel(p)} বিক্রি ${taka(p.sellingPrice)}${isStaff ? '' : ` কেনা ${taka(p.purchasePrice)}`} ভরা ${(st.fullQty ?? 0) + (st.newQty ?? 0)}টা খালি ${st.emptyQty ?? 0}টা`;
  }).join(' | '));
  const dueCustomers = customers.map((c) => ({ name: c.name, due: (dueBy.get(String(c._id)) ?? 0) + (c.openingDuePoisha ?? 0) }))
    .filter((c) => c.due > 0).sort((a, b) => b.due - a.due).slice(0, 15);
  lines.push(`Customer মোট ${customers.length} জন। বাকি আছে: ${dueCustomers.length ? dueCustomers.map((c) => `${c.name} ${taka(c.due)}`).join(', ') : 'কারো বাকি নাই'}`);
  if (suppliers.length) lines.push('Supplier/plant: ' + suppliers.map((x) => x.name + ((x.brandAuthorizations ?? []).length ? ` (${x.brandAuthorizations.map((b) => b.brand).join('/')})` : '')).join(', '));
  const pending = batches.flatMap((b) => (b.items ?? []).map((i) => ({ ...i, supplier: b.supplierName })))
    .filter((i) => (i.dispatchedQty ?? 0) > (i.receivedQty ?? 0));
  if (pending.length) lines.push('Refill বাকি (plant-এ খালি গেছে, ভরা আসে নাই): ' + pending.slice(0, 8).map((i) => `${i.brand ?? ''} ${i.cylinderSizeKg ?? ''}kg ${i.dispatchedQty - i.receivedQty}টা`).join(', '));
  if (dash && isStaff) lines.push(`আজ: বিক্রি ${taka(dash.today.sales.totalPoisha)} (${dash.today.sales.count}টা sale), নগদ ${taka(dash.today.sales.paidPoisha)}, আজকের বাকি ${taka(dash.today.sales.duePoisha)}। মোট customer বাকি ${taka(dash.customerDue.outstandingDuePoisha)}। Stock ভরা ${dash.stock.fullQty + dash.stock.newQty}টা খালি ${dash.stock.emptyQty}টা। (মাসের আয়/খরচ/লাভ ও supplier বাকি শুধু owner দেখতে পারেন।)`);
  else if (dash) lines.push(`আজ: বিক্রি ${taka(dash.today.sales.totalPoisha)} (${dash.today.sales.count}টা sale), নগদ ${taka(dash.today.sales.paidPoisha)}, আজকের বাকি ${taka(dash.today.sales.duePoisha)}। মোট customer বাকি ${taka(dash.customerDue.outstandingDuePoisha)}। Stock ভরা ${dash.stock.fullQty + dash.stock.newQty}টা খালি ${dash.stock.emptyQty}টা। এই মাস: আয় ${taka(dash.month.incomePoisha)}, খরচ ${taka(dash.month.expensePoisha)}, supplier-কে দেওয়া ${taka(dash.month.outflowPoisha)}, net ${taka(dash.month.netPoisha)}। Supplier কেনার বাকি ${taka(dash.supplierDue.purchaseDuePoisha)}।`);
  if (sub) lines.push(`Subscription: ${effectiveStatus(sub, new Date())}, মেয়াদ ${new Date(sub.currentPeriodEnd).toISOString().slice(0, 10)} পর্যন্ত।`);
  const roles = members.reduce((a, m) => ({ ...a, [m.role]: (a[m.role] ?? 0) + 1 }), {});
  lines.push(`Team: ${Object.entries(roles).map(([r, n]) => `${r} ${n} জন`).join(', ') || 'শুধু owner'}`);
  return lines.join('\n').slice(0, 3500);
}

const MAX_MESSAGE = 1000;
const contextCache = new Map(); // businessId -> {at, text}; 60s, chat bursts reuse
async function dealerContext(businessId, role) {
  const key = `${businessId}:${role === 'staff' ? 'staff' : 'owner'}`;
  const hit = contextCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.text;
  const text = await buildDealerContext(businessId, role);
  contextCache.set(key, { at: Date.now(), text });
  if (contextCache.size > 200) contextCache.delete(contextCache.keys().next().value);
  return text;
}
const buckets = new Map();
function rateLimited(businessId, limit) {
  const now = Date.now();
  const bucket = (buckets.get(businessId) ?? []).filter((t) => now - t < 60_000);
  bucket.push(now);
  buckets.set(businessId, bucket);
  return bucket.length > limit;
}
// Daily AI cap per business (Dhaka day) so a shared demo login or a
// runaway client cannot burn the free Groq/Gemini quota for everyone.
const dailyBuckets = new Map();
function dailyLimited(businessId, limit) {
  const day = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const key = `${businessId}:${day}`;
  const count = (dailyBuckets.get(key) ?? 0) + 1;
  dailyBuckets.set(key, count);
  if (dailyBuckets.size > 500) {
    for (const k of dailyBuckets.keys()) if (!k.endsWith(day)) dailyBuckets.delete(k);
  }
  return count > limit;
}

function providers() {
  const list = [];
  if (process.env.GEMINI_API_KEY) list.push({ name: 'gemini', key: process.env.GEMINI_API_KEY, model: process.env.AI_MODEL || 'gemini-2.0-flash-lite' });
  if (process.env.GROQ_API_KEY) list.push({ name: 'groq', key: process.env.GROQ_API_KEY, model: 'openai/gpt-oss-120b' });
  if (process.env.OPENROUTER_API_KEY) list.push({ name: 'openrouter', key: process.env.OPENROUTER_API_KEY, model: 'meta-llama/llama-3.3-70b-instruct:free' });
  return list;
}

async function callLlm(p, messages, shortMessages) {
  if (p.name === 'gemini') {
    // Fastest model first, thinking off, small output. A timeout/5xx on one
    // model must NOT kill the chat: fall through to the next model, then
    // retry once with a short prompt (no history, trimmed context).
    const clean = (msgs) => {
      const turns = [];
      for (const m of msgs) {
        if (!m.content?.trim()) continue;
        const last = turns[turns.length - 1];
        if (last && last.role === m.role) last.content += `\n${m.content}`;
        else turns.push({ ...m });
      }
      while (turns.length && turns[0].role === 'assistant') turns.shift();
      return turns;
    };
    const models = [...new Set([p.model, 'gemini-2.0-flash-lite', 'gemini-2.0-flash', 'gemini-flash-latest', 'gemini-1.5-flash'])];
    const deadline = Date.now() + 28_000;
    let lastErr = 'gemini 0';
    const attempts = [
      ...models.map((model) => ({ model, turns: clean(messages) })),
      { model: models[0], turns: clean(shortMessages ?? messages) },
    ];
    for (const { model, turns } of attempts) {
      const remain = deadline - Date.now();
      if (remain < 3000) break;
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            signal: AbortSignal.timeout(Math.min(12_000, remain)),
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': p.key },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
              contents: turns.map((m) => ({
                role: m.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: m.content }],
              })),
              generationConfig: {
                responseMimeType: 'application/json',
                temperature: 0.4,
                maxOutputTokens: 500,
                thinkingConfig: { thinkingBudget: 0 },
              },
            }),
          },
        );
        if (res.ok) {
          const data = await res.json();
          return data?.candidates?.[0]?.content?.parts?.map((part) => part.text).join('') ?? '';
        }
        lastErr = `gemini ${res.status}`;
        console.error(`[ai] gemini model ${model} failed: HTTP ${res.status}`, (await res.text().catch(() => '')).slice(0, 200));
        if (res.status === 401 || res.status === 403) break; // bad key: retry won't help
      } catch (e) {
        lastErr = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'gemini timeout' : 'gemini network';
        console.error(`[ai] gemini model ${model} error:`, lastErr);
      }
    }
    throw new Error(lastErr);
  }
  const base = p.name === 'groq' ? 'https://api.groq.com/openai/v1' : 'https://openrouter.ai/api/v1';
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
    body: JSON.stringify({
      model: p.model,
      temperature: 0.4,
      max_tokens: 500,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
    }),
  });
  if (!res.ok) throw new Error(`${p.name} ${res.status}`);
  const data = await res.json();
  return data?.choices?.[0]?.message?.content ?? '';
}

export const createAiRouter = (auth) => {
  const router = express.Router();
  const tenant = withTenant(auth, ['owner', 'admin', 'staff']); // chat only talks/proposes; saves stay subscription-gated

  router.post('/chat', ...tenant, async (req, res) => {
    const chain = providers();
    if (chain.length === 0) return res.status(503).json({ error: 'AI_NOT_CONFIGURED' });
    const isDemo = req.auth.isDemo === true;
    // Subscription gate: expired/cancelled businesses use the frontend
    // rule parser instead of burning provider quota. Demo is exempt
    // (showcase) but tightly capped below.
    if (!isDemo) {
      const sub = await Subscription.findOne({ businessId: req.auth.businessId })
        .select('status currentPeriodEnd').lean().catch(() => null);
      const status = sub ? effectiveStatus(sub, new Date()) : 'none';
      if (status !== 'trial' && status !== 'active') {
        return res.status(403).json({ error: 'AI_SUBSCRIPTION_INACTIVE', code: 'SUBSCRIPTION_INACTIVE' });
      }
    }
    if (rateLimited(req.auth.businessId, isDemo ? 5 : 20)) {
      return res.status(429).json({ error: 'একটু ধীরে বলুন, এক মিনিট পর আবার চেষ্টা করুন।' });
    }
    if (dailyLimited(req.auth.businessId, isDemo ? 30 : 300)) {
      return res.status(429).json({ error: 'আজকের AI limit শেষ। কাল আবার চেষ্টা করুন।', code: 'AI_DAILY_LIMIT' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, MAX_MESSAGE) : '';
    if (!message) return res.status(400).json({ error: 'Message লাগবে।' });
    const history = Array.isArray(body.history)
      ? body.history
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .slice(-6)
          .map((m) => ({ role: m.role, content: m.content.slice(0, 600) }))
      : [];
    let context = '';
    try { context = await dealerContext(req.auth.businessId, req.auth.role); }
    catch (e) { console.error('[ai] context failed:', e?.message); }
    if (!context && typeof body.context === 'string') context = body.context.slice(0, 2000);
    const messages = [
      ...history,
      { role: 'user', content: context ? `[Dealer-এর আসল data:\n${context}]\n\nDealer বললেন: ${message}` : message },
    ];
    try {
      const shortMessages = [{ role: 'user', content: context ? `[Data: ${context.slice(0, 1200)}]\nDealer: ${message}` : message }];
      let raw = null;
      let usedProvider = null;
      let lastErr = null;
      for (const p of chain) {
        try {
          raw = await callLlm(p, messages, shortMessages);
          usedProvider = p.name;
          break;
        } catch (e) {
          lastErr = e;
          console.error(`[ai] provider ${p.name} failed:`, e?.message ?? 'unknown');
        }
      }
      if (raw === null) throw lastErr ?? new Error('AI_UNAVAILABLE');
      const p = { name: usedProvider };
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = { reply: raw, action: null };
      }
      const reply = typeof parsed.reply === 'string' && parsed.reply.trim() ? parsed.reply : 'বুঝতে পারলাম না, আবার বলুন।';
      const action = parsed.action && typeof parsed.action === 'object' ? parsed.action : null;
      return res.json({ reply, action, provider: p.name });
    } catch (err) {
      // Never log the key or provider payload — status only.
      console.error('[ai] chat failed:', err?.message ?? 'unknown');
      return res.status(502).json({ error: 'AI_UNAVAILABLE', code: String(err?.message ?? 'unknown').slice(0, 40) });
    }
  });

  return router;
};
