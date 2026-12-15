import express from 'express';
import { withTenant } from '../auth/middleware.js';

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

const SYSTEM_PROMPT = `তুমি GasHisab-এর AI সহকারী। তুমি বাংলাদেশের LPG গ্যাস dealer-এর সাথে বাংলায় (সহজ Bangla + দরকারে easy English) বন্ধুর মতো কথা বলো। ছোট উত্তর দিও না — পুরা, সাহায্যকারী উত্তর দাও, উদাহরণসহ।
Dealer বিক্রি, বাকি, খরচ, কেনা, refill, stock, customer নিয়ে বললে তুমি action প্রস্তাব করবে। টাকা save করার আগে dealer-কে confirm করতে হবে — সেটা frontend করবে, তুমি শুধু প্রস্তাব দাও।
সবসময় শুধু এই JSON format-এ উত্তর দাও, অন্য কিছু না:
{"reply":"বাংলায় পুরা উত্তর","action":null}
অথবা action থাকলে:
{"reply":"বাংলায় বুঝিয়ে বলো কী save হবে","action":{"intent":"sale|payment|expense|purchase|refill_dispatch|refill_receive|add_customer|query_today|query_stock|query_due|query_due_list|query_low_stock|query_profit","customerName":"নাম বা null","supplierName":"নাম বা null","phone":"01... বা null","quantity":সংখ্যা বা null,"amountTaka":মোট টাকা বা null,"dueTaka":বাকি টাকা বা null,"paidTaka":নগদ টাকা বা null,"sizeKg":12 বা null,"brand":"bashundhara|jamuna|omera|beximco|orion|totalgaz বা null"}}
Context-এ dealer-এর আজকের হিসাব দেওয়া থাকলে সেটা ব্যবহার করে উত্তর দাও। না জানলে বানিয়ে বলো না।`;

const MAX_MESSAGE = 1000;
const RATE_LIMIT = 20; // per business per minute
const buckets = new Map();

function rateLimited(businessId) {
  const now = Date.now();
  const bucket = (buckets.get(businessId) ?? []).filter((t) => now - t < 60_000);
  bucket.push(now);
  buckets.set(businessId, bucket);
  return bucket.length > RATE_LIMIT;
}

function provider() {
  if (process.env.GEMINI_API_KEY) return { name: 'gemini', key: process.env.GEMINI_API_KEY, model: process.env.AI_MODEL || 'gemini-2.5-flash' };
  if (process.env.GROQ_API_KEY) return { name: 'groq', key: process.env.GROQ_API_KEY, model: process.env.AI_MODEL || 'llama-3.3-70b-versatile' };
  if (process.env.OPENROUTER_API_KEY) return { name: 'openrouter', key: process.env.OPENROUTER_API_KEY, model: process.env.AI_MODEL || 'meta-llama/llama-3.3-70b-instruct:free' };
  return null;
}

async function callLlm(p, messages) {
  const signal = AbortSignal.timeout(20_000);
  if (p.name === 'gemini') {
    // Gemini rejects a conversation whose first turn is the model, and
    // free-tier model names get retired — drop leading assistant turns
    // and fall back across current flash models on 400/404/429.
    const turns = [...messages];
    while (turns.length && turns[0].role === 'assistant') turns.shift();
    const models = [...new Set([p.model, 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-flash-latest'])];
    let lastStatus = 0;
    for (const model of models) {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(20_000),
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': p.key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents: turns.map((m) => ({
              role: m.role === 'assistant' ? 'model' : 'user',
              parts: [{ text: m.content }],
            })),
            generationConfig: { responseMimeType: 'application/json', temperature: 0.4 },
          }),
        },
      );
      if (res.ok) {
        const data = await res.json();
        return data?.candidates?.[0]?.content?.parts?.map((part) => part.text).join('') ?? '';
      }
      lastStatus = res.status;
      console.error(`[ai] gemini model ${model} failed: HTTP ${res.status}`);
      if (![400, 404, 429].includes(res.status)) break;
    }
    throw new Error(`gemini ${lastStatus}`);
  }
  const base = p.name === 'groq' ? 'https://api.groq.com/openai/v1' : 'https://openrouter.ai/api/v1';
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
    body: JSON.stringify({
      model: p.model,
      temperature: 0.4,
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
    const p = provider();
    if (!p) return res.status(503).json({ error: 'AI_NOT_CONFIGURED' });
    if (rateLimited(req.auth.businessId)) {
      return res.status(429).json({ error: 'একটু ধীরে বলুন, এক মিনিট পর আবার চেষ্টা করুন।' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, MAX_MESSAGE) : '';
    if (!message) return res.status(400).json({ error: 'Message লাগবে।' });
    const history = Array.isArray(body.history)
      ? body.history
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .slice(-10)
          .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE) }))
      : [];
    const context = typeof body.context === 'string' ? body.context.slice(0, 2000) : '';
    const messages = [
      ...history,
      { role: 'user', content: context ? `[Dealer-এর হিসাব context: ${context}]\n${message}` : message },
    ];
    try {
      const raw = await callLlm(p, messages);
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
      return res.status(502).json({ error: 'AI_UNAVAILABLE' });
    }
  });

  return router;
};
