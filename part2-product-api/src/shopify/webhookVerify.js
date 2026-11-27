import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Shopify HTTPS webhook verification:
 *   HMAC-SHA256(rawBody, appClientSecret) -> base64, compared with the
 *   X-Shopify-Hmac-Sha256 header in constant time.
 * MUST use the raw bytes as received – re-serialising parsed JSON changes
 * whitespace/key order and breaks the signature.
 *
 * `secrets` may contain two values during client-secret rotation (Shopify can
 * keep signing with the old secret for up to an hour).
 */
export function verifyShopifyHmac(rawBody, headerValue, secrets) {
  if (!Buffer.isBuffer(rawBody) || !headerValue || typeof headerValue !== 'string') return false;
  let received;
  try {
    received = Buffer.from(headerValue, 'base64');
  } catch {
    return false;
  }
  if (received.length !== 32) return false; // SHA-256 digest length
  return secrets.some((secret) => {
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    return timingSafeEqual(expected, received);
  });
}

export function signShopifyBody(rawBody, secret) {
  return createHmac('sha256', secret).update(rawBody).digest('base64');
}
