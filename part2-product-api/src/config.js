import 'dotenv/config';

const SUPPORTED_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

/**
 * Reads and validates configuration from environment variables.
 * Secrets are never logged; `describe()` returns a redacted summary.
 */
export function loadConfig(env = process.env) {
  const config = {
    shopDomain: (env.SHOPIFY_SHOP_DOMAIN || '').trim().toLowerCase(),
    apiVersion: (env.SHOPIFY_API_VERSION || '2026-10').trim(),
    clientId: env.SHOPIFY_CLIENT_ID || '',
    clientSecret: env.SHOPIFY_CLIENT_SECRET || '',
    accessToken: env.SHOPIFY_ADMIN_ACCESS_TOKEN || '',
    webhookSecrets: (env.SHOPIFY_WEBHOOK_SECRET || env.SHOPIFY_CLIENT_SECRET || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    defaultLocationId: env.SHOPIFY_DEFAULT_LOCATION_ID || '',
    port: Number(env.PORT || 3000),
    logLevel: env.LOG_LEVEL || 'info',
    databasePath: env.DATABASE_PATH || './data/product-api.sqlite',
    apiKey: env.API_KEY || '',
  };

  const problems = [];
  if (!SUPPORTED_DOMAIN.test(config.shopDomain)) problems.push('SHOPIFY_SHOP_DOMAIN must be <store>.myshopify.com');
  if (!/^\d{4}-(01|04|07|10)$/.test(config.apiVersion)) problems.push('SHOPIFY_API_VERSION must look like 2026-10');
  if (!config.accessToken && !(config.clientId && config.clientSecret)) {
    problems.push('Set SHOPIFY_ADMIN_ACCESS_TOKEN or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET');
  }
  if (config.webhookSecrets.length === 0) problems.push('SHOPIFY_WEBHOOK_SECRET (or SHOPIFY_CLIENT_SECRET) is required to verify webhooks');

  config.problems = problems;
  config.describe = () => ({
    shopDomain: config.shopDomain,
    apiVersion: config.apiVersion,
    auth: config.accessToken ? 'static access token' : 'client credentials grant',
    webhookVerification: `${config.webhookSecrets.length} key(s) configured`,
    defaultLocationId: config.defaultLocationId || '(first active location)',
    databasePath: config.databasePath,
    restEndpointsProtected: Boolean(config.apiKey),
  });
  return config;
}
