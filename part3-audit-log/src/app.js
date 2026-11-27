import express from 'express';
import { EventEmitter } from 'node:events';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth, canSeeStore } from './api/auth.js';
import { storesRouter } from './api/stores.js';
import { activitiesRouter, CATEGORIES, ACTIONS, ACTOR_TYPES } from './api/activities.js';
import { deliveriesRouter } from './api/deliveries.js';
import { ingestRouter } from './ingest/routes.js';
import { createProcessor } from './processing/processor.js';
import { createQueue } from './worker/queue.js';
import { createAdminClient } from './shopify/adminClient.js';
import { createSecretBox } from './lib/crypto.js';
import { REQUIRED_SCOPES, SUBSCRIBED_TOPICS } from './shopify/topics.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp({ db, config, logger, fetchImpl }) {
  const secretBox = createSecretBox(config.encryptionKey);
  const adminClient = createAdminClient({ apiVersion: config.apiVersion, secretBox, logger, fetchImpl });
  const bus = new EventEmitter();
  bus.setMaxListeners(1000);
  const auth = createAuth(db);
  const processDelivery = createProcessor({ db, adminClient, logger, enableEnrichment: config.enableEventsEnrichment, bus });
  const queue = createQueue({ db, processDelivery, logger, ...config.worker });

  if (config.bootstrapAdminKey && !auth.hasUsers()) {
    auth.createUser({ name: 'Bootstrap admin', role: 'admin', apiKey: config.bootstrapAdminKey });
    logger.info('auth.bootstrap_admin_created');
  }

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const t = Date.now();
    res.on('finish', () => {
      if (req.path.startsWith('/api')) logger.info('http.request', { method: req.method, path: req.originalUrl.split('?')[0], status: res.statusCode, ms: Date.now() - t });
    });
    next();
  });

  // Ingestion: authenticated by HMAC, raw body – mounted before express.json.
  app.use('/api/webhooks', ingestRouter({ db, config, secretBox, logger, queue }));

  app.use(express.json({ limit: '256kb' }));
  app.get('/health', (req, res) => res.json({ ok: true }));

  const api = express.Router();
  api.use(auth.authenticate);
  api.get('/meta', (req, res) =>
    res.json({
      user: { name: req.user.name, role: req.user.role },
      categories: CATEGORIES,
      implemented_categories: ['products', 'collections', 'discounts', 'themes_code'],
      actions: ACTIONS,
      actor_types: ACTOR_TYPES,
      topics: SUBSCRIBED_TOPICS.map((t) => t.topic),
      required_scopes: REQUIRED_SCOPES,
      api_version: config.apiVersion,
      display_time_zone: 'Asia/Kolkata',
    }),
  );
  api.use('/stores', storesRouter({ db, auth, secretBox, adminClient, config, logger }));
  api.use('/activities', activitiesRouter({ db }));
  api.use('/deliveries', deliveriesRouter({ db, auth, queue, logger }));

  // Server-Sent Events: push new activities the caller is allowed to see.
  api.get('/stream', (req, res) => {
    res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.flushHeaders();
    const onActivity = (a) => {
      if (canSeeStore(req.user, a.store_id)) res.write(`event: activity\ndata: ${JSON.stringify(a)}\n\n`);
    };
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    bus.on('activity', onActivity);
    req.on('close', () => {
      clearInterval(ping);
      bus.off('activity', onActivity);
    });
  });
  app.use('/api', api);

  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'INVALID_JSON' } });
    logger.error('http.unhandled', { error: err });
    res.status(500).json({ error: { code: 'INTERNAL' } });
  });

  return { app, queue, auth, bus };
}
