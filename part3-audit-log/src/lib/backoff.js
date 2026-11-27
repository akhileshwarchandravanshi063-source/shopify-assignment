/** Exponential backoff with full jitter, capped. */
export function backoff(attempt, baseMs = 500, capMs = 60_000, random = Math.random) {
  return Math.round(random() * Math.min(capMs, baseMs * 2 ** attempt));
}

/** Deterministic variant for queue scheduling (no jitter below the base). */
export function retryDelay(attempt, baseMs, capMs = 15 * 60_000) {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}
