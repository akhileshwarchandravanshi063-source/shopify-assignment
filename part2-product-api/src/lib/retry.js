/**
 * Exponential backoff with full jitter (AWS architecture blog pattern):
 *   delay = random(0, min(cap, base * 2^attempt))
 * A server-provided wait (Retry-After / GraphQL cost restore time) wins when
 * it is larger, so we never hammer a throttled bucket.
 */
export function backoffDelay(attempt, { baseMs = 500, capMs = 10_000, minMs = 0, random = Math.random } = {}) {
  const exp = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.max(minMs, Math.round(random() * exp));
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
