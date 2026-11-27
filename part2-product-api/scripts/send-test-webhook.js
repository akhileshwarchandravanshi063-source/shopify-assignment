/**
 * Sends a correctly signed products/update webhook to the LOCAL server so the
 * verification + idempotency path can be tested without Shopify.
 *   npm run webhook:send-test                 # new delivery
 *   npm run webhook:send-test -- --repeat     # same webhook id twice (duplicate)
 *   npm run webhook:send-test -- --bad-hmac   # expect 401
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { signShopifyBody } from '../src/shopify/webhookVerify.js';

const base = process.env.LOCAL_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const secret = (process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_CLIENT_SECRET || '').split(',')[0];
const shop = process.env.SHOPIFY_SHOP_DOMAIN;
const repeat = process.argv.includes('--repeat');
const badHmac = process.argv.includes('--bad-hmac');

const body = JSON.stringify({
  id: 7_000_000_001,
  admin_graphql_api_id: 'gid://shopify/Product/7000000001',
  title: 'Sample tee (test webhook)',
  status: 'active',
  vendor: 'Acme',
  updated_at: new Date().toISOString(),
  variants: [{ id: 1, price: '499.00', sku: 'TEE-S' }],
});
const webhookId = randomUUID();
const headers = {
  'content-type': 'application/json',
  'x-shopify-topic': 'products/update',
  'x-shopify-shop-domain': shop,
  'x-shopify-webhook-id': webhookId,
  'x-shopify-event-id': randomUUID(),
  'x-shopify-api-version': process.env.SHOPIFY_API_VERSION || '2026-10',
  'x-shopify-triggered-at': new Date().toISOString(),
  'x-shopify-hmac-sha256': badHmac ? 'AAAA' : signShopifyBody(Buffer.from(body), secret),
};
for (let i = 0; i < (repeat ? 2 : 1); i++) {
  const res = await fetch(`${base}/api/webhooks/products-update`, { method: 'POST', headers, body });
  console.log(`delivery ${i + 1}: HTTP ${res.status}`, await res.text());
}
