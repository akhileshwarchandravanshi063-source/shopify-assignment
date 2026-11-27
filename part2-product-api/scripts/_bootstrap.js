import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/lib/logger.js';
import { createTokenProvider } from '../src/shopify/auth.js';
import { createShopifyClient } from '../src/shopify/client.js';

export function bootstrap() {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel });
  if (config.problems.length) {
    console.error('Configuration problems:\n - ' + config.problems.join('\n - '));
    process.exit(1);
  }
  const shopify = createShopifyClient({ ...config, tokenProvider: createTokenProvider(config), logger });
  return { config, logger, shopify };
}

export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}
