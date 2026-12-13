// Sliding-window rate limiter — Cloudflare-style per-IP rate limiting rules.
// In-memory (single process), safe for dev and the standalone prod server.
//
// Buckets used by the proxy:
//   /v1/*  → apiLimit()  (default 120 req/min per IP, PRIME_API_RPM)
//   rest   → webLimit()  (default  90 req/min per IP, PRIME_WEB_RPM)
// Brute-forcing gateway keys also trips authFailLimit() inside relay/auth.ts.

export interface RateVerdict {
  allowed: boolean
  /** requests recorded inside the current window (accepted + rejected) */
  count: number
  /** how many more requests this window would accept right now */
  remaining: number
  /** seconds until the oldest hit leaves the window (Retry-After) */
  retryAfterSec: number
}

export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>()
  private maxKeys: number

  constructor(readonly limit: number, readonly windowMs: number, maxKeys = 20_000) {
    this.maxKeys = maxKeys
  }

  hit(key: string, now: number = Date.now()): RateVerdict {
    this.evictIfNeeded()
    const windowStart = now - this.windowMs
    const arr = this.hits.get(key)
    const fresh = arr ? arr.filter((t) => t > windowStart) : []
    // Rejected attempts count too — hammering keeps the window hot.
    fresh.push(now)
    this.hits.set(key, fresh)
    const allowed = fresh.length <= this.limit
    const oldest = fresh[0]
    return {
      allowed,
      count: fresh.length,
      remaining: Math.max(0, this.limit - fresh.length),
      retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)),
    }
  }

  clear(key?: string): void {
    if (key === undefined) this.hits.clear()
    else this.hits.delete(key)
  }

  size(): number {
    return this.hits.size
  }

  /** Bound memory: drop the oldest-inserted keys when the map grows too big. */
  private evictIfNeeded(): void {
    if (this.hits.size < this.maxKeys) return
    for (const k of this.hits.keys()) {
      this.hits.delete(k)
      if (this.hits.size < this.maxKeys * 0.9) break
    }
  }
}

function envInt(name: string, dflt: number): number {
  const raw = process.env[name]
  if (!raw) return dflt
  const n = parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : dflt
}

const API_WINDOW_MS = 60_000
const WEB_WINDOW_MS = 60_000

let apiL: SlidingWindowLimiter | null = null
let webL: SlidingWindowLimiter | null = null
let authFailL: SlidingWindowLimiter | null = null

/** Per-IP ceiling for the Anthropic-compatible API (/v1/*). */
export function apiLimit(): SlidingWindowLimiter {
  if (!apiL) apiL = new SlidingWindowLimiter(envInt('PRIME_API_RPM', 120), API_WINDOW_MS)
  return apiL
}

/** Per-IP ceiling for the website + dashboard routes. */
export function webLimit(): SlidingWindowLimiter {
  if (!webL) webL = new SlidingWindowLimiter(envInt('PRIME_WEB_RPM', 90), WEB_WINDOW_MS)
  return webL
}

/** Failed gateway-key authentications per IP (brute-force lockout). */
export function authFailLimit(): SlidingWindowLimiter {
  if (!authFailL) authFailL = new SlidingWindowLimiter(12, 10 * 60_000)
  return authFailL
}

/** Test hook: forget every recorded bucket. */
export function resetSecurityLimiters(): void {
  apiL = null
  webL = null
  authFailL = null
}
