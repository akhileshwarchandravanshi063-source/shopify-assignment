/**
 * Minimal structured JSON logger with recursive redaction.
 *
 * Rules (enforced here, not left to call sites):
 *  - Keys that look like credentials are replaced with "[REDACTED]".
 *  - Keys that commonly carry personal data (email, phone, address, names of
 *    customers) are replaced with "[PII]".
 *  - Strings that look like Shopify tokens/secrets are masked even when they
 *    appear under an innocent key.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEYS = /(token|secret|password|authorization|api[-_]?key|hmac|cookie|signature|credential)/i;
const PII_KEYS = /(email|phone|address|first_?name|last_?name|customer|ip_?address|zip|postal)/i;
const SECRET_VALUE = /\b(shp(at|ca|ss|ua|pa)_[A-Za-z0-9]+|[A-Fa-f0-9]{32,})\b/g;

export function redact(value, depth = 0) {
  if (depth > 6) return '[depth]';
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '[REDACTED]');
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redact(value.message), code: value.code };
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.test(k)) out[k] = '[REDACTED]';
      else if (PII_KEYS.test(k)) out[k] = '[PII]';
      else out[k] = redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function createLogger({ level = 'info', sink = (line) => process.stdout.write(line + '\n') } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  const log = (lvl, msg, fields = {}) => {
    if (LEVELS[lvl] < min) return;
    sink(JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg, ...redact(fields) }));
  };
  return {
    debug: (m, f) => log('debug', m, f),
    info: (m, f) => log('info', m, f),
    warn: (m, f) => log('warn', m, f),
    error: (m, f) => log('error', m, f),
  };
}
