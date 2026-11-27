import express from 'express';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { productsRouter } from './routes/products.js';
import { webhooksRouter } from './routes/webhooks.js';
import { HttpError, UpstreamError } from './lib/errors.js';

/**
 * Express app factory. All collaborators are injected so tests can run the
 * real HTTP stack against a fake Shopify client.
 */
export function createApp({ config, logger, products, webhookStore, idempotency }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Request id + access log (method, path, status, duration – never bodies or headers).
  app.use((req, res, next) => {
    req.id = req.get('x-request-id') || randomUUID();
    res.set('x-request-id', req.id);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      logger.info('http.request', {
        requestId: req.id,
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
      });
    });
    next();
  });

  app.get('/health', (req, res) => res.json({ ok: true, apiVersion: config.apiVersion }));

  // Webhooks are mounted BEFORE express.json so the raw body survives for HMAC.
  // They authenticate via HMAC, not via API key.
  app.use('/api/webhooks', (req, res, next) => (req.method === 'POST' ? next() : requireApiKey(req, res, next)), webhooksRouter({ config, webhookStore, logger }));

  app.use(express.json({ limit: '1mb' }));
  app.use('/api/products', requireApiKey, productsRouter({ products, idempotency }));

  app.use((req, res) => res.status(404).json({ error: { code: 'ROUTE_NOT_FOUND', message: `${req.method} ${req.path} not found` } }));

  // Central error mapping.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON' } });
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
    }
    if (err instanceof HttpError) {
      if (err instanceof UpstreamError && err.retryAfterSeconds) res.set('Retry-After', String(err.retryAfterSeconds));
      const level = err.status >= 500 ? 'error' : 'warn';
      logger[level]('http.error', { requestId: req.id, status: err.status, code: err.code, message: err.message });
      return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details }, requestId: req.id });
    }
    logger.error('http.unhandled', { requestId: req.id, error: err });
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Unexpected error' }, requestId: req.id });
  });

  function requireApiKey(req, res, next) {
    if (!config.apiKey) return next();
    const given = Buffer.from(req.get('x-api-key') || '');
    const expected = Buffer.from(config.apiKey);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid x-api-key' } });
  }

  return app;
}
