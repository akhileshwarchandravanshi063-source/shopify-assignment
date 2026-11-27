import express, { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { verifyBase64Hmac, verifyHexHmac, sha256Hex } from '../lib/crypto.js';
import { toUtcIso } from '../lib/time.js';
import { SUBSCRIBED_TOPICS } from '../shopify/topics.js';

const KNOWN_TOPICS = new Set(SUBSCRIBED_TOPICS.map((t) => t.topic));

/**
 * Ingestion = verify + persist + ack. No business processing on the request
 * path: Shopify gets a 200 in milliseconds and the queue worker does the rest.
 */
export function ingestRouter({ db, config, secretBox, logger, queue }) {
  const router = Router();
  const raw = express.raw({ type: '*/*', limit: '2mb' });

  const storeByDomain = db.prepare('SELECT * FROM stores WHERE shop_domain = ?');
  const insertDelivery = db.prepare(`
    INSERT INTO webhook_deliveries (store_id, source, topic, delivery_id, event_id, api_version, triggered_at, received_at, payload_json, payload_sha256)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source, delivery_id) DO NOTHING`);
  const disconnect = db.prepare(`UPDATE stores SET installation_status = 'disconnected', disconnected_at = ?, token_ciphertext = NULL, client_secret_ciphertext = NULL WHERE id = ?`);

  // ---- Shopify webhooks (all topics, all stores) -------------------------------
  router.post('/shopify', raw, (req, res) => {
    const shop = (req.get('x-shopify-shop-domain') || '').toLowerCase();
    const topic = req.get('x-shopify-topic');
    const webhookId = req.get('x-shopify-webhook-id');
    const ctx = { shop, topic, webhookId };

    const store = storeByDomain.get(shop);
    // Unknown/disconnected stores and bad signatures look identical to the caller.
    const secrets = store
      ? [store.webhook_secret_ciphertext ? secretBox.decrypt(store.webhook_secret_ciphertext, `store:${store.shop_domain}:webhook_secret`) : null, config.appClientSecret]
      : [];
    if (!store || store.installation_status !== 'connected' || !verifyBase64Hmac(req.body, req.get('x-shopify-hmac-sha256'), secrets)) {
      logger.warn('ingest.rejected', { ...ctx, reason: !store ? 'unknown_store' : store.installation_status !== 'connected' ? 'store_disconnected' : 'bad_hmac' });
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (!webhookId || !topic) return res.status(400).json({ error: 'missing X-Shopify-Webhook-Id / X-Shopify-Topic' });

    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'invalid JSON' });
    }

    if (topic === 'app/uninstalled') {
      // Shopify revokes the token on uninstall; wipe ours and stop accepting events.
      disconnect.run(new Date().toISOString(), store.id);
      logger.warn('store.uninstalled', { shop });
      return res.status(200).json({ received: true });
    }
    if (!KNOWN_TOPICS.has(topic)) {
      logger.info('ingest.ignored_topic', ctx);
      return res.status(200).json({ received: true, ignored: true });
    }

    const result = insertDelivery.run(
      store.id,
      'shopify_webhook',
      topic,
      webhookId,
      req.get('x-shopify-event-id') ?? null,
      req.get('x-shopify-api-version') ?? null,
      toUtcIso(req.get('x-shopify-triggered-at')),
      new Date().toISOString(),
      JSON.stringify(payload),
      sha256Hex(req.body),
    );
    const duplicate = result.changes === 0;
    logger.info(duplicate ? 'ingest.duplicate_delivery' : 'ingest.queued', ctx);
    if (!duplicate) setImmediate(() => queue?.tick().catch(() => {}));
    return res.status(200).json({ received: true, duplicate });
  });

  // ---- CI/CD deployment events (GitHub-style HMAC) -------------------------------
  router.post('/ci', raw, (req, res) => {
    if (!config.ciWebhookSecret || !verifyHexHmac(req.body, req.get('x-hub-signature-256'), config.ciWebhookSecret)) {
      logger.warn('ingest.ci_rejected', { reason: 'bad_signature' });
      return res.status(401).json({ error: 'unauthorized' });
    }
    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'invalid JSON' });
    }
    const store = storeByDomain.get(String(payload.store_domain || '').toLowerCase());
    if (!store || store.installation_status !== 'connected') return res.status(422).json({ error: 'store_domain is not a connected store' });

    const deliveryId = req.get('x-delivery-id') || String(payload.deployment_id || randomUUID());
    const result = insertDelivery.run(
      store.id,
      'ci_deployment',
      'ci/theme_deploy',
      deliveryId,
      payload.deployment_id ? String(payload.deployment_id) : null,
      null,
      toUtcIso(payload.deployed_at),
      new Date().toISOString(),
      JSON.stringify(payload),
      sha256Hex(req.body),
    );
    if (result.changes) setImmediate(() => queue?.tick().catch(() => {}));
    logger.info(result.changes ? 'ingest.ci_queued' : 'ingest.ci_duplicate', { shop: store.shop_domain, deliveryId });
    return res.status(200).json({ received: true, duplicate: result.changes === 0 });
  });

  return router;
}
