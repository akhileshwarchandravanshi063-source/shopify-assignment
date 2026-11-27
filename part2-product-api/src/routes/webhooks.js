import express, { Router } from 'express';
import { verifyShopifyHmac } from '../shopify/webhookVerify.js';
import { productWebhookSchema } from '../validation/schemas.js';

/**
 * POST /api/webhooks/products-update
 *
 * Order of checks (each failure returns before any side effect):
 *  1. Raw body captured (express.raw) – needed for HMAC.
 *  2. HMAC valid                        -> else 401 (Shopify retries; a forged call gets nothing)
 *  3. Topic is products/update and shop matches our store -> else 400 / 403
 *  4. JSON parses and payload has the fields we rely on   -> else 400
 *  5. Idempotent insert (webhook id, event id, updated_at ordering)
 *  6. 200 quickly (Shopify expects a response within ~5s)
 *
 * Duplicates are acknowledged with 200 so Shopify stops retrying.
 */
export function webhooksRouter({ config, webhookStore, logger }) {
  const router = Router();

  router.post(
    '/products-update',
    express.raw({ type: '*/*', limit: '2mb' }),
    (req, res) => {
      const h = (name) => req.get(name);
      const webhookId = h('x-shopify-webhook-id');
      const topic = h('x-shopify-topic');
      const shop = (h('x-shopify-shop-domain') || '').toLowerCase();
      const ctx = { webhookId, topic, shop };

      if (!verifyShopifyHmac(req.body, h('x-shopify-hmac-sha256'), config.webhookSecrets)) {
        logger.warn('webhook.hmac_invalid', ctx);
        return res.status(401).json({ error: { code: 'INVALID_HMAC', message: 'Webhook signature verification failed' } });
      }
      if (topic !== 'products/update') {
        logger.warn('webhook.unexpected_topic', ctx);
        return res.status(400).json({ error: { code: 'UNEXPECTED_TOPIC', message: `Expected products/update, got ${topic}` } });
      }
      if (shop !== config.shopDomain) {
        logger.warn('webhook.unknown_shop', ctx);
        return res.status(403).json({ error: { code: 'UNKNOWN_SHOP', message: 'Webhook is for a store this service does not manage' } });
      }
      if (!webhookId) {
        return res.status(400).json({ error: { code: 'MISSING_WEBHOOK_ID', message: 'X-Shopify-Webhook-Id header is required' } });
      }

      let payload;
      try {
        payload = JSON.parse(req.body.toString('utf8'));
      } catch {
        return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Body is not valid JSON' } });
      }
      const parsed = productWebhookSchema.safeParse(payload);
      if (!parsed.success) {
        logger.warn('webhook.invalid_payload', { ...ctx, issues: parsed.error.issues.map((i) => i.path.join('.')) });
        return res.status(400).json({
          error: { code: 'INVALID_PAYLOAD', message: 'Payload missing required fields', details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
        });
      }

      try {
        const result = webhookStore.recordProductUpdate({
          webhookId,
          eventId: h('x-shopify-event-id'),
          topic,
          shopDomain: shop,
          apiVersion: h('x-shopify-api-version'),
          triggeredAt: h('x-shopify-triggered-at'),
          payload: parsed.data,
        });
        logger.info(result.duplicate ? 'webhook.duplicate_ignored' : 'webhook.recorded', {
          ...ctx,
          productId: parsed.data.admin_graphql_api_id,
          outcome: result.outcome,
          reason: result.reason,
        });
        return res.status(200).json({ received: true, duplicate: result.duplicate, outcome: result.outcome ?? null });
      } catch (err) {
        // 500 -> Shopify will retry later (up to 8 times over 4 hours).
        logger.error('webhook.persist_failed', { ...ctx, error: err });
        return res.status(500).json({ error: { code: 'PERSIST_FAILED', message: 'Could not record webhook' } });
      }
    },
  );

  // Inspection helper for testing/demo (protected by API key like the rest of /api).
  router.get('/events', (req, res) => {
    res.json({ data: webhookStore.listEvents(Math.min(Number(req.query.limit) || 50, 200)) });
  });

  return router;
}
