import { AppError } from '../errors.js';

/**
 * UddoktaPay hosted-checkout client (injectable — tests substitute a stub
 * with the same shape, so no test ever touches the network).
 *
 * Built to the official UddoktaPay API reference (uddoktapay.readme.io):
 *   - Create Charge:  POST {apiUrl}/api/checkout-v2
 *       header  RT-UDDOKTAPAY-API-KEY: <apiKey>
 *       body    { full_name, email, amount (taka, string), metadata,
 *                 redirect_url, return_type ("GET"|"POST"), cancel_url,
 *                 webhook_url }
 *       answer  { status: true, message: "Payment Url", payment_url }
 *   - Verify Payment: POST {apiUrl}/api/verify-payment
 *       header  RT-UDDOKTAPAY-API-KEY: <apiKey>
 *       body    { invoice_id }
 *       answer  { full_name, email, amount, fee, charged_amount,
 *                 invoice_id, metadata, payment_method, transaction_id,
 *                 status: "COMPLETED" | "PENDING" | "ERROR" }
 *
 * Amounts cross this boundary in TAKA (the gateway's unit); everything
 * inside GasHisab stays integer poisha. Plan prices are whole taka, so
 * the conversion is exact — a non-whole-taka amount is a bug and throws.
 */

const gatewayError = (message) => new AppError(502, 'PAYMENT_GATEWAY_ERROR', message);

const parseMetadata = (value) => {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* fall through to empty metadata */ }
  }
  return {};
};

export const createUddoktaPayClient = ({ apiUrl, apiKey, fetchImpl } = {}) => {
  const baseUrl = typeof apiUrl === 'string' ? apiUrl.trim().replace(/\/+$/, '') : '';
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const configured = Boolean(baseUrl && key);
  const doFetch = fetchImpl ?? globalThis.fetch;

  const post = async (path, body) => {
    let response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'RT-UDDOKTAPAY-API-KEY': key,
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw gatewayError('The payment gateway could not be reached.');
    }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok || !data || typeof data !== 'object') {
      throw gatewayError('The payment gateway returned an unexpected response.');
    }
    return data;
  };

  return {
    isConfigured: () => configured,

    /**
     * Create a hosted checkout. Returns { paymentUrl } — the dealer is
     * redirected there to pay with bKash/Nagad/Rocket/cards.
     */
    createCharge: async ({ fullName, email, amountPoisha, metadata, redirectUrl, cancelUrl, webhookUrl }) => {
      if (!configured) throw new AppError(503, 'PAYMENT_NOT_CONFIGURED', 'Online payment is not configured.');
      if (!Number.isSafeInteger(amountPoisha) || amountPoisha < 100 || amountPoisha % 100 !== 0) {
        throw gatewayError('Subscription amounts must be a whole number of taka.');
      }
      const data = await post('/api/checkout-v2', {
        full_name: fullName,
        email,
        amount: String(amountPoisha / 100),
        metadata,
        redirect_url: redirectUrl,
        return_type: 'GET',
        cancel_url: cancelUrl,
        webhook_url: webhookUrl,
      });
      if (data.status !== true || typeof data.payment_url !== 'string' || !data.payment_url) {
        throw gatewayError('The payment gateway did not return a payment URL.');
      }
      return { paymentUrl: data.payment_url };
    },

    /**
     * Server-side verification of one invoice. This — never the IPN body
     * alone — decides whether a payment really completed.
     */
    verifyPayment: async (invoiceId) => {
      if (!configured) throw new AppError(503, 'PAYMENT_NOT_CONFIGURED', 'Online payment is not configured.');
      const data = await post('/api/verify-payment', { invoice_id: invoiceId });
      return {
        status: typeof data.status === 'string' ? data.status : undefined,
        amount: data.amount,
        chargedAmount: data.charged_amount,
        fee: data.fee,
        invoiceId: typeof data.invoice_id === 'string' ? data.invoice_id : invoiceId,
        transactionId: typeof data.transaction_id === 'string' ? data.transaction_id : undefined,
        paymentMethod: typeof data.payment_method === 'string' ? data.payment_method : undefined,
        metadata: parseMetadata(data.metadata),
        fullName: data.full_name,
        email: data.email,
      };
    },
  };
};

export default createUddoktaPayClient;
