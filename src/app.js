import cors from 'cors';
import express from 'express';
import { toNodeHandler } from 'better-auth/node';
import { toHttpError } from './errors.js';
import { createBusinessRouter } from './routes/businesses.js';
import { createCatalogRouter } from './routes/catalog.js';
import { createInventoryRouter } from './routes/inventory.js';
import { createPurchaseRouter } from './routes/purchases.js';
import { createSaleRouter } from './routes/sales.js';
import { createCustomerRouter } from './routes/customers.js';
import { createSupplierRouter } from './routes/suppliers.js';
import { createRefillBatchRouter, createRefillRateRouter, createRefillRouter } from './routes/refills.js';
import { createReportRouter } from './routes/reports.js';
import { createAutomationRouter } from './routes/automation.js';
import { createExpenseCategoryRouter, createExpenseRouter } from './routes/expenses.js';
import { createWarehouseRouter } from './routes/warehouses.js';
import { createDeliveryTripRouter } from './routes/delivery-trips.js';
import { createAdminSubscriptionRouter, createSubscriptionRouter } from './routes/subscriptions.js';
import { createAdminRouter } from './routes/admin.js';
import { createAiRouter } from './routes/ai.js';
import { createPresenceRouter } from './routes/presence.js';
import { createUddoktaPayClient } from './modules/uddoktapay.client.js';
import { resolveClientIp } from './security/client-ip.js';
import { isAllowedUnsafeRequest } from './security/request-origin.js';
import { blockDemoAuthAction } from './auth/middleware.js';

export const createApp = ({ auth, config }) => {
  if (!auth || !config) throw new Error('Better Auth and validated configuration are required.');
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  // Trust only the configured number of proxy hops; req.ip is then derived
  // from the socket plus that trusted chain, never from an arbitrary header.
  if (config.trustedProxyHops > 0) app.set('trust proxy', config.trustedProxyHops);
  // Always overwrite the rate-limit IP header. A client-supplied value is
  // untrusted at runtime; only the test environment may pin it for determinism.
  app.use((req, _res, next) => {
    req.headers['x-gashisab-client-ip'] = resolveClientIp(req, config);
    next();
  });
  app.use(cors({
    origin(origin, callback) {
      callback(null, origin && config.allowedOrigins.includes(origin) ? origin : false);
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Business-Id'],
    maxAge: 600,
  }));
  // Production session cookies use SameSite=None so a separately hosted frontend can authenticate.
  // That removes the browser's same-site CSRF barrier, so unsafe methods must prove a trusted
  // browser origin (Origin, then Referer, then Fetch Metadata). Non-browser clients without any
  // of those headers are allowed because they carry no ambient browser credentials.
  app.use((req, res, next) => {
    if (isAllowedUnsafeRequest(req, config.allowedOrigins)) return next();
    return res.status(403).json({ error: 'Origin not allowed.' });
  });
  // Honest password reset: without a configured mail sender the reset
  // email cannot go out, so answer 503 instead of Better Auth's generic
  // "check your email" — the forgot page then shows WhatsApp fallback.
  app.post('/api/auth/request-password-reset', (req, res, next) => {
    if (config.mail) return next();
    return res.status(503).json({
      error: 'Password reset email is not configured yet.',
      code: 'MAIL_NOT_CONFIGURED',
    });
  });
  // Demo account can never change its password/email or delete itself.
  app.use('/api/auth', blockDemoAuthAction(auth));
  // Better Auth must receive the raw request before Express body parsers consume it.
  app.all('/api/auth/*splat', toNodeHandler(auth));
  app.get('/api/health', (_req, res) => {
    res.json({ success: true, message: 'GasHisab API is running', timestamp: new Date().toISOString() });
  });
  app.use(express.json({ limit: '32kb' }));
  app.use(express.urlencoded({ extended: true, limit: '32kb' }));
  // Business context routes — authenticated, tenant-scoped.
  app.use('/api/businesses', createBusinessRouter(auth));
  // Catalog (hybrid shared + tenant-owned Brand/CylinderSize + tenant Product), authenticated & tenant-scoped.
  app.use('/api/catalog', createCatalogRouter(auth));
  // Inventory foundation (stock, opening stock, adjustments, reconciliation), tenant-scoped.
  app.use('/api/inventory', createInventoryRouter(auth));
  app.use('/api/purchases', createPurchaseRouter(auth));
  app.use('/api/sales', createSaleRouter(auth));
  app.use('/api/customers', createCustomerRouter(auth));
  app.use('/api/suppliers', createSupplierRouter(auth));
  // Refill workflow (core): rates, batch dispatch/receipts, issue resolutions,
  // replacement receipts, supplier payments and refill account — tenant-scoped.
  app.use('/api/refill-rates', createRefillRateRouter(auth));
  app.use('/api/refill-batches', createRefillBatchRouter(auth));
  app.use('/api/refills', createRefillRouter(auth));
  // Expenses (Phase 2 Step 8): tenant-scoped; void-only corrections, no delete.
  app.use('/api/expenses', createExpenseRouter(auth));
  app.use('/api/expense-categories', createExpenseCategoryRouter(auth));
  // Dashboard & Reports foundation (Phase 2 Step 9), read-only, tenant-scoped.
  app.use('/api/reports', createReportRouter(auth));
  // Automation V1 (low stock / due reminders / daily report notifications), tenant-scoped.
  app.use('/api/automation', createAutomationRouter(auth));
  app.use('/api/warehouses', createWarehouseRouter(auth));
  // Van Load / Delivery Trip (ভ্যান হিসাব): load -> sell -> return hisab.
  app.use('/api/delivery-trips', createDeliveryTripRouter(auth));
  // Subscription & Billing (platform SaaS layer). The gateway client is
  // injectable through config (`config.uddoktapayClient`, used by tests);
  // otherwise it is built from the optional UDDOKTAPAY_* env pair — absent
  // env means an unconfigured client and checkout answers 503.
  const uddoktapayGateway = config.uddoktapayClient ?? createUddoktaPayClient(config.uddoktapay ?? {});
  const frontendOrigin = config.allowedOrigins.find((origin) => origin !== config.baseURL) ?? config.baseURL;
  const subscriptionCheckoutUrls = {
    redirectUrl: `${frontendOrigin}/dashboard/billing?payment=success`,
    cancelUrl: `${frontendOrigin}/dashboard/billing?payment=cancelled`,
    webhookUrl: `${config.baseURL}/api/subscription/webhook`,
  };
  app.use('/api/subscription', createSubscriptionRouter(auth, {
    gateway: uddoktapayGateway,
    checkoutUrls: subscriptionCheckoutUrls,
  }));
  app.use('/api/admin', createAdminSubscriptionRouter(auth));
  // Platform Admin (super-admin only): overview, businesses, claim reviews.
  app.use('/api/admin', createAdminRouter(auth));
  // AI assistant chat (LLM talks + proposes actions; saves stay dealer-confirmed).
  app.use('/api/ai', createAiRouter(auth));
  // Presence heartbeat (online/last-seen for admin, privacy-safe).
  app.use('/api/presence', createPresenceRouter(auth));
  // Mount additional business routes above this point; the JSON 404 and error handler must stay last.
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const { status, body } = toHttpError(error);
    // Only server failures are unexpected enough to log; never log request bodies
    // or credentials, and never report a client validation problem as a 500.
    if (status >= 500) console.error(`Unhandled request error (${error?.name ?? 'Error'}).`);
    return res.status(status).json(body);
  });
  return app;
};
