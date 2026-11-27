import { loadConfig } from './config.js';
import { createLogger } from './lib/logger.js';
import { createTokenProvider } from './shopify/auth.js';
import { createShopifyClient } from './shopify/client.js';
import { createProductService } from './services/productService.js';
import { openDatabase } from './store/db.js';
import { createWebhookStore } from './store/webhookStore.js';
import { createIdempotencyStore } from './store/idempotencyStore.js';
import { createApp } from './app.js';

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });

if (config.problems.length) {
  logger.error('config.invalid', { problems: config.problems });
  process.exit(1);
}

const tokenProvider = createTokenProvider(config);
const shopify = createShopifyClient({ ...config, tokenProvider, logger });
const db = openDatabase(config.databasePath);

const app = createApp({
  config,
  logger,
  products: createProductService({ shopify, logger, defaultLocationId: config.defaultLocationId }),
  webhookStore: createWebhookStore(db),
  idempotency: createIdempotencyStore(db),
});

const server = app.listen(config.port, () => {
  logger.info('server.started', { port: config.port, config: config.describe() });
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    logger.info('server.stopping', { signal });
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
