/**
 * Upstream resilience layer for the relay.
 *
 * The model backend rate-limits independently of this gateway (per upstream
 * account, not per gateway key) — so even a single "Unlimited" key can see
 * 429s when the backend is busy. Instead of surfacing that to the IDE, we:
 *
 *   1. Gate upstream calls through a small concurrency limiter (smooths the
 *      parallel bursts Claude Code & friends fire) — queued briefly instead
 *      of rejected.
 *   2. Retry transient upstream failures (429 / 5xx / network blips) with
 *      exponential backoff + jitter, honouring any Retry-After hint the
 *      backend puts in its error message.
 *   3. Let the route fail over across the model family if a whole backend
 *      stays busy (see `failoverChain` in models.ts) — response carries
 *      `x-prime-fallback: 1` + `x-prime-backend` so it stays transparent.
 */

/*
 * Pacing (re-tuned 2026-11-08, "fast flow" fix):
 *
 * The old tuning slept 2s → 4s → 8s per tier across a 5-tier failover chain
 * with the client's connection held in total silence — IDEs (zcode, Claude
 * Code) watch for bytes and reconnect after ~30-40s of nothing, and every
 * reconnect spawned a zombie retry loop that still held an upstream slot.
 * Death spiral: silent 40s stalls → reconnect storms → breaker opens.
 *
 * Now each tier retries FAST (2 attempts, ~0.7s apart) and hands off to the
 * next tier / the independent qwen pool quickly. Streaming responses start
 * flowing immediately with SSE heartbeat comments, so the client never sees
 * a silent connection while we walk the chain. If everything stays busy past
 * the route's deadline, the caller gets a clean retryable 429 with a
 * Retry-After hint instead of a hang — the client's own backoff then handles
 * the long ~45-60s upstream window without holding our slots hostage.
 */
const DEFAULT_ATTEMPTS = 2
const DEFAULT_BASE_DELAY_MS = 700
const DEFAULT_MAX_DELAY_MS = 2_500
const DEFAULT_JITTER_MS = 300

export interface RetryOptions {
  /** Total attempts including the first (default 2). */
  attempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  jitterMs?: number
  /** Abort signal — a disconnected client stops the retry loop instantly. */
  signal?: AbortSignal
  /** Which upstream quota pool this call belongs to (default 'glm'). */
  pool?: string
  /**
   * HIGH-USAGE FAST-SWITCH (owner: "should get highest priority on high
   * traffic usage", 2026-11-28). Return true when the credential that just
   * failed has a healthy sibling in the pool — the retry then happens
   * IMMEDIATELY with zero backoff, so the gateway lands on the other host
   * the same instant instead of waiting 0.7–2.5s on a busy one. Host
   * switching outranks polite waiting.
   */
  fastSwitch?: () => boolean
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>
}

/**
 * Quota-pool identity for a backend model. The upstream platform enforces
 * limits PER MODEL FAMILY, not per gateway key: the glm-* family shares one
 * saturation window while qwen-* has its own independent pool. A 429 storm
 * on glm must never block qwen (and vice versa) — the breaker below is
 * therefore per-pool.
 */
export function poolOf(backend?: string | null): string {
  return (backend ?? '').toLowerCase().startsWith('qwen') ? 'qwen' : 'glm'
}

/** Thrown when the client hung up while we were acquiring upstream capacity. */
export class ClientGoneError extends Error {
  constructor() {
    super('Client disconnected — upstream acquisition cancelled')
    this.name = 'ClientGoneError'
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ClientGoneError()
}

/**
 * Promise that rejects with ClientGoneError as soon as `signal` aborts.
 * Null when no signal. The rejection is pre-caught so it can never surface
 * as an unhandled rejection when it loses a race.
 */
function goneWhen(signal?: AbortSignal): Promise<never> | null {
  if (!signal) return null
  const p = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(new ClientGoneError())
      return
    }
    signal.addEventListener('abort', () => reject(new ClientGoneError()), { once: true })
  })
  p.catch(() => {})
  return p
}

export interface UpstreamErrorClass {
  retryable: boolean
  rateLimited: boolean
  retryAfterSec: number | null
}

/** Errors we consider worth retrying (429s, upstream 5xx, transport blips). */
const RETRYABLE = /429|too many requests|rate.?limit|status 5\d\d|internal server error|bad gateway|service unavailable|overloaded|timeout|timed ?out|econnreset|econnrefused|fetch failed|socket hang up|network/i

/** Pull a "retry after N seconds" hint out of an upstream error message. */
function parseRetryAfterSec(message: string): number | null {
  const m = message.match(/retry.?after[^0-9]{0,12}(\d{1,4})\s*(s|sec|seconds)?/i)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n > 0 && n <= 600 ? Math.ceil(n) : null
}

// ---------------------------------------------------------------- circuit breaker
/*
 * The built-in upstream credential is a SHARED pool — when a pool is
 * saturated, every model in that family 429s at once. The breaker stops
 * pile-ons: if MANY concurrent requests are all collecting 429s (a reconnect
 * storm), it opens for a cooldown and requests fail FAST with an accurate
 * Retry-After.
 *
 * PER-POOL STATE (2026-11-08 fix): glm-* and qwen-* are independent quota
 * pools upstream. Previously ONE shared breaker meant a glm saturation
 * window also skipped the qwen tier during failover — the "tried every
 * model tier" message was a lie because the independent pool never got a
 * shot. Now each pool trips and cools down on its own; a glm outage leaves
 * qwen fully available to the failover sweep.
 *
 * Threshold is high (60 in 90s) on purpose: ONE patient streaming request
 * legitimately sweeps the failover chain for up to ~90s (heartbeats keep the
 * client alive) — that's ~8 glm-pool 429 notes per sweep × ~7 sweeps ≈ 56
 * failures of hunting, which must NOT trip the breaker. Only truly
 * concurrent pile-ons (2+ clients × sweeps at once) cross the threshold.
 */
const BREAKER_THRESHOLD = 60
const BREAKER_WINDOW_MS = 90_000
const BREAKER_COOLDOWN_MS = 15_000

interface PoolBreaker {
  failures: number[] // timestamps of recent upstream rate-limit failures
  openUntil: number | null
  probeInFlight: boolean
}

const breakers = new Map<string, PoolBreaker>()

function breakerFor(pool: string): PoolBreaker {
  let b = breakers.get(pool)
  if (!b) {
    b = { failures: [], openUntil: null, probeInFlight: false }
    breakers.set(pool, b)
  }
  return b
}

/**
 * What actually went wrong upstream — the route maps this to the right
 * Anthropic error type (rate_limit_error vs api_error) and HTTP status
 * (429 vs 502), so IDEs get honest retry semantics instead of a generic
 * "backend busy" that may be a transport failure in disguise.
 */
export type BusyKind = 'rate-limit' | 'transport' | 'breaker' | 'deadline'

export class UpstreamBusyError extends Error {
  readonly retryAfterSec: number | null
  readonly kind: BusyKind
  constructor(message: string, retryAfterSec: number | null = null, kind: BusyKind = 'rate-limit') {
    super(message)
    this.name = 'UpstreamBusyError'
    this.retryAfterSec = retryAfterSec
    this.kind = kind
  }
}

export interface BreakerState {
  open: boolean
  /** ms until the breaker closes (0 when closed). */
  retryInMs: number
  recentRateLimitFailures: number
}

/**
 * Breaker state for one pool — or, with no pool argument, an aggregate view
 * (open if ANY pool is open; retryInMs waits for the slowest; failures summed).
 */
export function upstreamBreakerState(pool?: string): BreakerState {
  const now = Date.now()
  if (pool) {
    const b = breakerFor(pool)
    const open = b.openUntil !== null && now < b.openUntil
    return {
      open,
      retryInMs: open ? b.openUntil! - now : 0,
      recentRateLimitFailures: b.failures.filter((t) => now - t < BREAKER_WINDOW_MS).length,
    }
  }
  let open = false
  let retryInMs = 0
  let failures = 0
  for (const b of breakers.values()) {
    if (b.openUntil !== null && now < b.openUntil) {
      open = true
      retryInMs = Math.max(retryInMs, b.openUntil - now)
    }
    failures += b.failures.filter((t) => now - t < BREAKER_WINDOW_MS).length
  }
  return { open, retryInMs, recentRateLimitFailures: failures }
}

/** Throws UpstreamBusyError (kind 'breaker') when THIS pool's breaker is open. */
export function assertUpstreamReady(pool = 'glm'): void {
  const b = breakerFor(pool)
  const now = Date.now()
  if (b.openUntil === null) return
  if (now < b.openUntil) {
    const s = Math.ceil((b.openUntil - now) / 1000)
    throw new UpstreamBusyError(
      `${pool} pool circuit breaker open after repeated rate limits — cooling down for ${s}s`,
      s,
      'breaker'
    )
  }
  // Cooldown elapsed → half-open: let exactly one probe through.
  if (b.probeInFlight) {
    throw new UpstreamBusyError(
      `${pool} pool circuit breaker half-open — a probe request is already in flight`,
      2,
      'breaker'
    )
  }
  b.probeInFlight = true
}

/** Record an upstream 429 in `pool`; opens that pool's breaker at threshold. */
export function noteUpstreamRateLimit(pool = 'glm'): void {
  const b = breakerFor(pool)
  const now = Date.now()
  b.failures = b.failures.filter((t) => now - t < BREAKER_WINDOW_MS)
  b.failures.push(now)
  if (b.probeInFlight || b.failures.length >= BREAKER_THRESHOLD) {
    b.openUntil = now + BREAKER_COOLDOWN_MS
    b.probeInFlight = false
  }
}

/** A clean upstream response resets THAT pool's breaker. */
export function noteUpstreamSuccess(pool = 'glm'): void {
  const b = breakerFor(pool)
  b.failures = []
  b.openUntil = null
  b.probeInFlight = false
}

/**
 * A half-open probe attempt ended with a non-rate-limit error (network blip,
 * queue timeout, …). Release the probe lock so later requests aren't stuck
 * behind "probe already in flight" — only a real 429 re-opens the breaker.
 */
export function noteProbeSettled(pool = 'glm'): void {
  const b = breakerFor(pool)
  if (b.probeInFlight && b.openUntil !== null && Date.now() >= b.openUntil) {
    b.probeInFlight = false
  }
}

/** Test-only reset. */
export function resetUpstreamBreaker(): void {
  breakers.clear()
}

export function classifyUpstreamError(e: unknown): UpstreamErrorClass {
  const message = e instanceof Error ? e.message : String(e)
  const rateLimited = /429|too many requests|rate.?limit/i.test(message)
  const retryable = rateLimited || RETRYABLE.test(message)
  return { retryable, rateLimited, retryAfterSec: parseRetryAfterSec(message) }
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/**
 * Run `fn`, retrying transient upstream failures with backoff + jitter.
 * Non-retryable errors throw through immediately. Aborting `signal` stops
 * the loop at the next attempt boundary (and interrupts backoff sleeps).
 */
export async function withUpstreamRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? DEFAULT_ATTEMPTS)
  const base = opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS
  const max = opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
  const jitter = opts.jitterMs ?? DEFAULT_JITTER_MS
  const sleep = opts.sleep ?? sleepMs
  const signal = opts.signal
  const pool = opts.pool ?? 'glm'

  // Rejects with ClientGoneError the moment the client hangs up.
  const gone = goneWhen(signal)

  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (gone && signal!.aborted) throw new ClientGoneError()
    try {
      const result = gone ? await Promise.race([fn(), gone]) : await fn()
      noteUpstreamSuccess(pool)
      return result
    } catch (e) {
      if (e instanceof ClientGoneError) throw e
      lastError = e
      const cls = classifyUpstreamError(e)
      if (!cls.retryable || attempt === attempts) throw e
      if (cls.rateLimited) noteUpstreamRateLimit(pool)
      // Stop mid-retry if THIS pool's breaker just opened — fail fast, don't
      // pile on. Other pools stay fully available.
      assertUpstreamReady(pool)
      // FAST SWITCH: another host/credential is healthy right now → retry
      // with NO nap. The next fn() call re-picks the pool's healthiest
      // entry, so this is the actual A→B host handover moment — highest
      // priority, ahead of backoff politeness.
      if (opts.fastSwitch?.()) continue
      const backoff = Math.min(max, base * 2 ** (attempt - 1))
      const hint = cls.retryAfterSec !== null ? Math.min(max, cls.retryAfterSec * 1000) : 0
      const nap = Math.min(max, Math.max(backoff, hint)) + Math.random() * jitter
      if (gone) {
        await Promise.race([sleep(nap), gone])
        throwIfAborted(signal)
      } else {
        await sleep(nap)
      }
    }
  }
  throw lastError
}

// ---------------------------------------------------------------- concurrency gate
const MAX_INFLIGHT = 2
const MAX_QUEUE_WAIT_MS = 6_000

let inflight = 0
const waiters: Array<() => void> = []

function releaseSlot(): void {
  inflight = Math.max(0, inflight - 1)
  const next = waiters.shift()
  if (next) next()
}

function leaveQueue(entry: () => void): void {
  const i = waiters.indexOf(entry)
  if (i >= 0) waiters.splice(i, 1)
}

/**
 * Serialize upstream access: at most MAX_INFLIGHT concurrent backend calls,
 * extra callers queue FIFO for up to MAX_QUEUE_WAIT_MS before failing with a
 * retryable "busy" error (so the retry loop above picks it up cleanly).
 * A disconnected client leaves the queue immediately — zombie requests can
 * no longer occupy slots while their owner is off reconnecting.
 */
export async function withUpstreamSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal)
  if (inflight >= MAX_INFLIGHT) {
    const gone = goneWhen(signal)
    // Holder object instead of a bare `let` — TS can't narrow assignments made
    // inside a promise executor, and would treat the bare variable as still null.
    const cleanupHolder: { fn: (() => void) | null } = { fn: null }
    const slot = new Promise<boolean>((resolve) => {
      const entry = () => {
        cleanupHolder.fn = null
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        cleanupHolder.fn = null
        leaveQueue(entry)
        resolve(false)
      }, MAX_QUEUE_WAIT_MS)
      cleanupHolder.fn = () => {
        clearTimeout(timer)
        leaveQueue(entry)
      }
      waiters.push(entry)
    })
    try {
      const granted = await Promise.race(gone ? [slot, gone] : [slot])
      if (!granted) {
        // Deliberately NOT worded like a rate limit: a full gateway queue is a
        // local backpressure signal, not an upstream 429 (and must not count
        // toward the upstream circuit breaker).
        throw new Error('Upstream queue timeout — gateway at max concurrency, retry shortly')
      }
    } finally {
      // Abort-loser cleanup: drop the dead waiter so a real slot grant later
      // isn't wasted on it. No-op once the slot settled normally.
      cleanupHolder.fn?.()
    }
  } else {
    inflight++
  }
  try {
    throwIfAborted(signal)
    return await fn()
  } finally {
    releaseSlot()
  }
}

/** Current gate state — exported for tests/observability. */
export function upstreamGateState(): { inflight: number; queued: number } {
  return { inflight, queued: waiters.length }
}

/** Test-only: reset the gate between unit tests. */
export function resetUpstreamGate(): void {
  inflight = 0
  waiters.length = 0
}
