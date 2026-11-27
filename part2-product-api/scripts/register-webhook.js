/**
 * Subscribes the app to PRODUCTS_UPDATE, pointing at this service.
 *   npm run webhook:register -- --url https://<your-tunnel>/api/webhooks/products-update
 * (Use a tunnel such as `cloudflared tunnel --url http://localhost:3000` or ngrok for local dev.)
 * Alternative: declare it in shopify.app.toml ([[webhooks.subscriptions]] topics=["products/update"]).
 */
import { bootstrap, arg } from './_bootstrap.js';
import { WEBHOOK_SUBSCRIPTION_CREATE } from '../src/shopify/queries.js';

const { shopify } = bootstrap();
const uri = arg('url');
if (!uri || !uri.startsWith('https://')) {
  console.error('Usage: npm run webhook:register -- --url https://<public-host>/api/webhooks/products-update');
  process.exit(1);
}
const data = await shopify.request(WEBHOOK_SUBSCRIPTION_CREATE, { topic: 'PRODUCTS_UPDATE', uri }, { operation: 'webhookSubscriptionCreate', idempotent: false });
const { webhookSubscription, userErrors } = data.webhookSubscriptionCreate;
if (userErrors.length) {
  console.error('Shopify rejected the subscription:', userErrors);
  process.exit(1);
}
console.log('Subscribed:', webhookSubscription);
