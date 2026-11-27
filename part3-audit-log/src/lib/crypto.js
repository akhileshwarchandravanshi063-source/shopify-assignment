import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Envelope-ready secret encryption for store credentials.
 * Format: v<keyVersion>:<iv b64>:<tag b64>:<ciphertext b64>  (AES-256-GCM)
 * The AAD binds a ciphertext to its store + field, so a token copied into
 * another store's row (or another column) fails to decrypt.
 * In production the key comes from a KMS (data key per tenant); here from ENCRYPTION_KEY.
 */
export function createSecretBox(keyB64, keyVersion = 1) {
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) throw new Error('encryption key must be 32 bytes');
  return {
    keyVersion,
    encrypt(plaintext, aad) {
      if (plaintext == null || plaintext === '') return null;
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(aad));
      const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
      return `v${keyVersion}:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
    },
    decrypt(blob, aad) {
      if (!blob) return null;
      const [, ivB64, tagB64, ctB64] = blob.split(':');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
    },
  };
}

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

/** Shopify: base64(HMAC-SHA256(rawBody, secret)) in X-Shopify-Hmac-Sha256. */
export function verifyBase64Hmac(rawBody, header, secrets) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string') return false;
  const received = Buffer.from(header, 'base64');
  if (received.length !== 32) return false;
  return secrets.filter(Boolean).some((s) => timingSafeEqual(createHmac('sha256', s).update(rawBody).digest(), received));
}

/** GitHub-style: "sha256=<hex>" in X-Hub-Signature-256 (used by the CI source). */
export function verifyHexHmac(rawBody, header, secret) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string' || !header.startsWith('sha256=') || !secret) return false;
  const received = Buffer.from(header.slice(7), 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export const signBase64 = (body, secret) => createHmac('sha256', secret).update(body).digest('base64');
export const signHex = (body, secret) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
