import { Router } from 'express';
import { storeScope } from './auth.js';
import { SHOP_QUERY, SUBSCRIBED_TOPICS, WEBHOOK_CREATE, WEBHOOK_DELETE, REQUIRED_SCOPES } from '../shopify/topics.js';

const DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

const publicStore = (s) => ({
  id: s.id,
  store_name: s.store_name,
  shop_domain: s.shop_domain,
  installation_status: s.installation_status,
  auth_mode: s.auth_mode,
  has_credentials: Boolean(s.token_ciphertext || s.client_secret_ciphertext),
  token_reference: s.token_ciphertext ? `enc:v${s.key_version}:${s.shop_domain}` : null, // a reference, never the token
  granted_scopes: s.granted_scopes,
  webhook_subscriptions: s.webhook_subscription_ids ? JSON.parse(s.webhook_subscription_ids).length : 0,
  connected_at: s.connected_at,
  disconnected_at: s.disconnected_at,
  last_event_at: s.last_event_at,
});

export function storesRouter({ db, auth, secretBox, adminClient, config, logger }) {
  const router = Router();

  router.get('/', (req, res) => {
    const scope = storeScope(req.user, 'id');
    const rows = db.prepare(`SELECT * FROM stores WHERE ${scope.sql} ORDER BY store_name`).all(...scope.params);
    res.json({ data: rows.map(publicStore), required_scopes: REQUIRED_SCOPES, topics: SUBSCRIBED_TOPICS.map((t) => t.topic) });
  });

  /**
   * POST /api/stores/connect (admin)
   * {
   *   shop_domain, store_name?,
   *   auth: { mode: "client_credentials", client_id, client_secret }   // Dev Dashboard app, same org
   *       | { mode: "access_token", access_token }                     // offline token from OAuth
   *       | { mode: "demo" },                                          // simulator: no Admin API calls
   *   webhook_secret?,           // per-store HMAC secret (defaults to SHOPIFY_APP_CLIENT_SECRET / client_secret)
   *   register_webhooks?: true   // needs PUBLIC_BASE_URL
   * }
   */
  router.post('/connect', auth.requireAdmin, async (req, res, next) => {
    try {
      const b = req.body ?? {};
      const domain = String(b.shop_domain || '').trim().toLowerCase();
      const mode = b.auth?.mode;
      const errors = [];
      if (!DOMAIN.test(domain)) errors.push('shop_domain must be <store>.myshopify.com');
      if (!['client_credentials', 'access_token', 'demo'].includes(mode)) errors.push('auth.mode must be client_credentials | access_token | demo');
      if (mode === 'client_credentials' && !(b.auth.client_id && b.auth.client_secret)) errors.push('client_id and client_secret required');
      if (mode === 'access_token' && !b.auth.access_token) errors.push('access_token required');
      if (mode === 'demo' && !b.webhook_secret) errors.push('webhook_secret required in demo mode');
      if (errors.length) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', details: errors } });

      const enc = (value, field) => secretBox.encrypt(value, `store:${domain}:${field}`);
      const webhookSecret = b.webhook_secret || (mode === 'client_credentials' ? b.auth.client_secret : null);
      const now = new Date().toISOString();

      const existing = db.prepare('SELECT id FROM stores WHERE shop_domain = ?').get(domain);
      const values = [
        b.store_name || domain.split('.')[0],
        'connected',
        mode,
        mode === 'access_token' ? enc(b.auth.access_token, 'token') : null,
        mode === 'client_credentials' ? b.auth.client_id : null,
        mode === 'client_credentials' ? enc(b.auth.client_secret, 'client_secret') : null,
        webhookSecret ? enc(webhookSecret, 'webhook_secret') : null,
        secretBox.keyVersion,
        now,
      ];
      let id;
      if (existing) {
        db.prepare(`UPDATE stores SET store_name=?, installation_status=?, auth_mode=?, token_ciphertext=?, client_id=?, client_secret_ciphertext=?,
                    webhook_secret_ciphertext=?, key_version=?, connected_at=?, disconnected_at=NULL WHERE id=?`).run(...values, existing.id);
        id = existing.id;
      } else {
        id = Number(
          db.prepare(`INSERT INTO stores (store_name, installation_status, auth_mode, token_ciphertext, client_id, client_secret_ciphertext,
                      webhook_secret_ciphertext, key_version, connected_at, shop_domain) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(...values, domain).lastInsertRowid,
        );
      }
      let store = db.prepare('SELECT * FROM stores WHERE id = ?').get(id);

      const report = { verified: false, webhooks: [] };
      if (mode !== 'demo') {
        // Prove the credentials work before we rely on them.
        try {
          const data = await adminClient.graphql(store, SHOP_QUERY);
          if (data.shop.myshopifyDomain.toLowerCase() !== domain) throw new Error('credentials belong to a different store');
          db.prepare('UPDATE stores SET store_name = COALESCE(?, store_name), granted_scopes = ? WHERE id = ?').run(b.store_name ? null : data.shop.name, adminClient.scopesFor(id) ?? null, id);
          report.verified = true;
        } catch (err) {
          db.prepare(`UPDATE stores SET installation_status = 'error' WHERE id = ?`).run(id);
          logger.warn('store.connect_verify_failed', { shop: domain, error: err.message });
          return res.status(422).json({ error: { code: 'CONNECT_VERIFY_FAILED', message: err.message } });
        }

        if (b.register_webhooks !== false) {
          if (!config.publicBaseUrl.startsWith('https://')) {
            report.webhooks.push({ skipped: 'PUBLIC_BASE_URL (https) not configured' });
          } else {
            const ids = [];
            for (const t of SUBSCRIBED_TOPICS) {
              try {
                const d = await adminClient.graphql(store, WEBHOOK_CREATE, { topic: t.enum, uri: `${config.publicBaseUrl}/api/webhooks/shopify` });
                const r = d.webhookSubscriptionCreate;
                if (r.userErrors.length) report.webhooks.push({ topic: t.topic, error: r.userErrors.map((e) => e.message).join('; ') });
                else {
                  ids.push(r.webhookSubscription.id);
                  report.webhooks.push({ topic: t.topic, ok: true });
                }
              } catch (err) {
                report.webhooks.push({ topic: t.topic, error: err.message });
              }
            }
            db.prepare('UPDATE stores SET webhook_subscription_ids = ? WHERE id = ?').run(JSON.stringify(ids), id);
          }
        }
      }
      store = db.prepare('SELECT * FROM stores WHERE id = ?').get(id);
      logger.info('store.connected', { shop: domain, mode, verified: report.verified });
      res.status(existing ? 200 : 201).json({ data: publicStore(store), report });
    } catch (err) {
      next(err);
    }
  });

  /** DELETE /api/stores/:id (admin) – remove our webhook subscriptions, wipe credentials, keep history. */
  router.delete('/:id', auth.requireAdmin, async (req, res) => {
    const store = db.prepare('SELECT * FROM stores WHERE id = ?').get(Number(req.params.id));
    if (!store) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    const removed = [];
    if (store.auth_mode !== 'demo' && store.webhook_subscription_ids) {
      for (const subId of JSON.parse(store.webhook_subscription_ids)) {
        try {
          await adminClient.graphql(store, WEBHOOK_DELETE, { id: subId });
          removed.push(subId);
        } catch (err) {
          logger.warn('store.webhook_delete_failed', { shop: store.shop_domain, error: err.message });
        }
      }
    }
    db.prepare(`UPDATE stores SET installation_status='disconnected', disconnected_at=?, token_ciphertext=NULL, client_secret_ciphertext=NULL,
                webhook_secret_ciphertext=NULL, webhook_subscription_ids=NULL WHERE id=?`).run(new Date().toISOString(), store.id);
    logger.info('store.disconnected', { shop: store.shop_domain });
    res.json({ data: publicStore(db.prepare('SELECT * FROM stores WHERE id = ?').get(store.id)), removed_subscriptions: removed.length });
  });

  return router;
}
