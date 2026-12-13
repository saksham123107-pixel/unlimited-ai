/**
 * In-memory per-key sliding-window rate limiter.
 * Tracks request timestamps for the last 60 seconds per API key.
 */

const WINDOW_MS = 60_000
const hits = new Map<string, number[]>()

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  limit: number
  retryAfterSec: number
}

/** limitRpm <= 0 means unlimited. */
export function checkRateLimit(keyId: string, limitRpm: number): RateLimitResult {
  const limit = Math.max(0, Math.floor(limitRpm || 0))
  if (limit <= 0) {
    return { allowed: true, remaining: Number.MAX_SAFE_INTEGER, limit: 0, retryAfterSec: 0 }
  }

  const now = Date.now()
  const arr = (hits.get(keyId) ?? []).filter((t) => now - t < WINDOW_MS)

  if (arr.length >= limit) {
    const oldest = Math.min(...arr)
    hits.set(keyId, arr)
    return {
      allowed: false,
      remaining: 0,
      limit,
      retryAfterSec: Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000)),
    }
  }

  arr.push(now)
  hits.set(keyId, arr)
  return { allowed: true, remaining: limit - arr.length, limit, retryAfterSec: 0 }
}
