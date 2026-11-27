import 'dotenv/config';

export function loadConfig(env = process.env) {
  const c = {
    port: Number(env.PORT || 4000),
    databasePath: env.DATABASE_PATH || './data/audit-log.sqlite',
    logLevel: env.LOG_LEVEL || 'info',
    apiVersion: env.SHOPIFY_API_VERSION || '2026-10',
    // Shared app credentials (one app installed on many stores). Per-store
    // secrets stored at connect time take precedence.
    appClientId: env.SHOPIFY_APP_CLIENT_ID || '',
    appClientSecret: env.SHOPIFY_APP_CLIENT_SECRET || '',
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
    encryptionKey: env.ENCRYPTION_KEY || '',
    bootstrapAdminKey: env.BOOTSTRAP_ADMIN_API_KEY || '',
    ciWebhookSecret: env.CI_WEBHOOK_SECRET || '',
    enableEventsEnrichment: env.ENABLE_SHOPIFY_EVENTS_ENRICHMENT === 'true',
    worker: {
      pollMs: Number(env.WORKER_POLL_MS || 500),
      maxAttempts: Number(env.WORKER_MAX_ATTEMPTS || 5),
      baseBackoffMs: Number(env.WORKER_BASE_BACKOFF_MS || 2000),
    },
    retention: {
      activityDays: Number(env.RETENTION_ACTIVITY_DAYS || 365),
      rawPayloadDays: Number(env.RETENTION_RAW_PAYLOAD_DAYS || 30),
    },
    displayTimeZone: 'Asia/Kolkata',
  };
  c.problems = [];
  try {
    if (Buffer.from(c.encryptionKey, 'base64').length !== 32) throw new Error();
  } catch {
    c.problems.push('ENCRYPTION_KEY must be 32 random bytes, base64-encoded (npm run gen-key)');
  }
  return c;
}
