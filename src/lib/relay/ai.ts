import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import ZAI from 'z-ai-web-dev-sdk'
import { db } from '@/lib/db'

/**
 * Upstream AI client pool for the gateway — MULTI-CREDENTIAL ROTATION.
 *
 * The upstream platform enforces limits per ACCOUNT (per-minute token
 * budgets, concurrency), not per gateway key — so even a single heavy user
 * exhausts one credential's quota. Instead of a single client, the gateway
 * now keeps a POOL of upstream credentials and rotates across them:
 *
 *   - built-in hosted credential (the environment's own SDK config),
 *   - any owner-provided keys saved in the dashboard (one per line, each
 *     optionally `apiKey|baseUrl`), and
 *   - EXTRA Z.AI HOSTS (owner request 2026-11-28: "z.ai is hosted on too
 *     many pcs — host a / host b — if host a got high usage switch b, if b
 *     got busy switch to a"). Each saved host URL becomes its own pool entry
 *     (host-a, host-b, …) paired with the built-in account key. Because
 *     every upstream call picks the healthiest entry, a host that returns
 *     429 / high-usage cools down and traffic instantly lands on the other
 *     host — and when that host gets busy too, the first one has usually
 *     recovered, so requests bounce BACK to it. Bidirectional by construction.
 *
 * Rotation rules:
 *   - Every upstream call picks the healthiest credential (fewest recent
 *     rate limits, least recently used) → load is spread across keys, which
 *     alone prevents most "high usage" 429s.
 *   - A 429 marks the credential cooling for a few seconds → the next
 *     attempt instantly SHIFTS to another key instead of waiting out the
 *     whole quota window. Repeated 429s ("high usage") extend the cooldown.
 *   - Auth failures (revoked key) cool the credential for a minute.
 *   - Success clears the cooldown immediately.
 *
 * The pool is rebuilt automatically when the saved settings change.
 */

const SETTING_UPSTREAM_KEY = 'upstreamApiKey'
const SETTING_UPSTREAM_BASE = 'upstreamBaseUrl'
const SETTING_UPSTREAM_KEYS = 'upstreamApiKeys'
const SETTING_UPSTREAM_HOSTS = 'upstreamHosts'

/** Env fallback for the Z.ai host list (newline or comma separated). */
const ENV_UPSTREAM_HOSTS = 'PRIME_ZAI_HOSTS'

/** Cooldown after a single upstream 429 — short: the next attempt shifts keys. */
const RATE_LIMIT_COOLDOWN_MS = 8_000
/** ≥ this many 429s inside the window = credential under high usage → longer cooldown. */
const HIGH_USAGE_THRESHOLD = 4
const HIGH_USAGE_WINDOW_MS = 60_000
const HIGH_USAGE_COOLDOWN_MS = 20_000
/** Auth failures (revoked/invalid key) cool down much longer. */
const AUTH_COOLDOWN_MS = 60_000

type ZaiClient = InstanceType<typeof ZAI>

async function getSetting(key: string): Promise<string | null> {
  const row = await db.setting.findUnique({ where: { key } })
  return row?.value ?? null
}

/** Same search order as the SDK: project dir → home → /etc. Returns baseUrl only. */
function discoverBaseUrl(): string | null {
  return discoverConfig().baseUrl
}

/**
 * Read the SDK config (.z-ai-config) the same way `ZAI.create()` does.
 * Gives us the built-in account's apiKey (to pair EXTRA hosts with) and its
 * baseUrl (to avoid duplicating the built-in host in the pool).
 */
function discoverConfig(): { apiKey: string | null; baseUrl: string | null } {
  for (const dir of [process.cwd(), homedir(), '/etc']) {
    try {
      const raw = readFileSync(path.join(dir, '.z-ai-config'), 'utf8')
      const cfg = JSON.parse(raw) as { apiKey?: string; baseUrl?: string }
      return {
        apiKey: typeof cfg.apiKey === 'string' && cfg.apiKey ? cfg.apiKey : null,
        baseUrl: typeof cfg.baseUrl === 'string' && cfg.baseUrl ? cfg.baseUrl.replace(/\/+$/, '') : null,
      }
    } catch {
      // keep looking
    }
  }
  return { apiKey: null, baseUrl: null }
}

/**
 * Parse the owner's Z.ai host list: one upstream base URL per line (commas
 * also accepted). Garbage lines are skipped, trailing slashes stripped,
 * duplicates removed. Used for the host A ↔ host B load pool.
 */
export function parseHostLines(raw: string | null | undefined): string[] {
  if (!raw) return []
  const out: string[] = []
  for (const piece of raw.split(/[\r\n,]+/)) {
    const host = piece.trim().replace(/\/+$/, '')
    if (!host) continue
    if (!/^https?:\/\//i.test(host)) continue
    if (host.length > 300) continue
    if (out.some((h) => h.toLowerCase() === host.toLowerCase())) continue
    out.push(host)
  }
  return out
}

/** Short stable label for a host pool entry: host-a, host-b, host-c, … */
export function hostLabel(index: number): string {
  const letter = String.fromCharCode(97 + (index % 26))
  const round = Math.floor(index / 26)
  return round > 0 ? `host-${letter}${round}` : `host-${letter}`
}

/** Pretty host for pool health display (hostname only — URLs are long). */
function hostDisplay(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function makeOwnerClient(apiKey: string, baseUrl: string | null): ZaiClient {
  const effectiveBase = baseUrl || discoverBaseUrl()
  if (!effectiveBase) {
    throw new Error(
      'Upstream API key is set but no base URL is known — save the Upstream base URL in the dashboard settings.'
    )
  }
  const Ctor = ZAI as unknown as new (cfg: { baseUrl: string; apiKey: string }) => ZaiClient
  return new Ctor({ baseUrl: effectiveBase, apiKey })
}

/** Never expose a raw key — masked preview only. */
function maskSecret(secret: string): string {
  if (secret.length <= 8) return '••••'
  return `${secret.slice(0, 3)}••••••••${secret.slice(-4)}`
}

// ------------------------------------------------------------------ pool

export interface CredentialHealth {
  id: string
  label: string
  kind: 'hosted' | 'owner' | 'host'
  masked: string | null
  healthy: boolean
  cooldownMs: number
  recentRateLimits: number
  lastUsedAt: number | null
}

export interface PoolEntry {
  id: string
  label: string
  kind: 'hosted' | 'owner' | 'host'
  apiKey: string | null
  /** Extra Z.ai host URL (kind 'host' only) — shown in pool health. */
  baseUrl?: string | null
  client: ZaiClient | null
  /** Auth-ready client (created lazily for owner keys that lack a base URL). */
  clientError: string | null
  cooldownUntil: number
  failures: number[] // recent 429 timestamps
  authCoolUntil: number
  lastUsedAt: number
}

/**
 * Parse the owner's multi-key textarea. One credential per line; each line
 * is an API key, optionally followed by `|baseUrl`. Blank lines ignored.
 */
export function parseOwnerKeyLines(raw: string | null | undefined): Array<{ apiKey: string; baseUrl: string | null }> {
  if (!raw) return []
  const out: Array<{ apiKey: string; baseUrl: string | null }> = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [apiKey, baseUrl] = trimmed.split('|', 2)
    const key = (apiKey ?? '').trim()
    if (key.length < 8 || /\s/.test(key)) continue // garbage line — skip, don't break the pool
    const base = (baseUrl ?? '').trim().replace(/\/+$/, '')
    out.push({ apiKey: key, baseUrl: base || null })
  }
  return out
}

function recentFails(e: PoolEntry, now = Date.now()): number {
  return e.failures.filter((t) => now - t < HIGH_USAGE_WINDOW_MS).length
}

export class UpstreamPool {
  private entries: PoolEntry[]

  constructor(entries: PoolEntry[]) {
    this.entries = entries
  }

  get size(): number {
    return this.entries.length
  }

  /**
   * Pick the healthiest credential: among usable, non-cooling ones, fewest
   * recent rate limits first, then least recently used (spreads load →
   * prevents high-usage 429s). Credentials without a working client are
   * skipped unless nothing else exists. If EVERY credential is cooling,
   * return the one whose cooldown expires soonest — still worth a shot.
   *
   * With ≥2 hosts this IS the A↔B switch: the least-recently-limited, least-
   * recently-used host wins; a busy host is cooling and loses the sort;
   * after cooldowns expire the previous host becomes the LRU pick again.
   */
  pick(): PoolEntry {
    const now = Date.now()
    const usable = this.entries.filter((e) => e.client !== null)
    const base = usable.length > 0 ? usable : this.entries
    const healthy = base.filter((e) => e.cooldownUntil <= now && e.authCoolUntil <= now)
    const candidates = healthy.length > 0 ? healthy : base
    const sorted = [...candidates].sort(
      (a, b) => recentFails(a, now) - recentFails(b, now) || a.lastUsedAt - b.lastUsedAt
    )
    const chosen = sorted[0]
    chosen.lastUsedAt = now
    return chosen
  }

  /** Upstream 429 → cool this key down; heavy repetition → longer cooldown. */
  noteRateLimit(id: string): void {
    const e = this.entries.find((x) => x.id === id)
    if (!e) return
    const now = Date.now()
    e.failures = e.failures.filter((t) => now - t < HIGH_USAGE_WINDOW_MS)
    e.failures.push(now)
    const highUsage = e.failures.length >= HIGH_USAGE_THRESHOLD
    e.cooldownUntil = now + (highUsage ? HIGH_USAGE_COOLDOWN_MS : RATE_LIMIT_COOLDOWN_MS)
  }

  /** Revoked / invalid key → stop using it for a while, let others serve. */
  noteAuthFailure(id: string): void {
    const e = this.entries.find((x) => x.id === id)
    if (!e) return
    e.authCoolUntil = Date.now() + AUTH_COOLDOWN_MS
  }

  /**
   * Host-level transport failure (unreachable / timed out / hung) → treated
   * exactly like a rate limit: the credential cools down, `pick()` shifts to
   * the OTHER glm host, and the SAME model keeps working (host A ↔ host B
   * bounce). Repeated failures lengthen the cooldown via the high-usage
   * threshold, same as 429 storms.
   */
  noteTransportFailure(id: string): void {
    this.noteRateLimit(id)
  }

  /** A clean response clears this key's cooldowns. */
  noteSuccess(id: string): void {
    const e = this.entries.find((x) => x.id === id)
    if (!e) return
    e.failures = []
    e.cooldownUntil = 0
    e.authCoolUntil = 0
  }

  /**
   * True when a credential OTHER than `excludeId` has a working client and
   * is not cooling down right now. The retry layer uses this as the
   * HIGH-USAGE FAST-SWITCH signal (owner: "should get highest priority on
   * high traffic usage"): when the host that just 429'd / failed has a
   * healthy sibling, the next attempt happens IMMEDIATELY — no backoff nap —
   * because pick() will hand over the other host anyway. Sleeping would only
   * delay the switch.
   */
  hasHealthyAlternative(excludeId: string): boolean {
    const now = Date.now()
    return this.entries.some(
      (e) => e.id !== excludeId && e.client !== null && e.cooldownUntil <= now && e.authCoolUntil <= now
    )
  }

  health(): CredentialHealth[] {
    const now = Date.now()
    return this.entries.map((e) => {
      const coolMs = Math.max(e.cooldownUntil - now, e.authCoolUntil - now, 0)
      return {
        id: e.id,
        label: e.label,
        kind: e.kind,
        // Host entries show WHERE they point (hostname) instead of the
        // masked shared key — that's the useful bit for the owner.
        masked:
          e.kind === 'host' && e.baseUrl
            ? hostDisplay(e.baseUrl)
            : e.apiKey
              ? maskSecret(e.apiKey)
              : 'built-in config',
        healthy: coolMs === 0 && !e.clientError,
        cooldownMs: coolMs,
        recentRateLimits: recentFails(e, now),
        lastUsedAt: e.lastUsedAt || null,
      }
    })
  }

  /** Client for a credential id (used by the legacy getZAI shim). */
  clientFor(id: string): ZaiClient | null {
    return this.entries.find((x) => x.id === id)?.client ?? null
  }
}

// ------------------------------------------------------------------ pool construction

let cachedPool: { signature: string; pool: UpstreamPool } | null = null

async function buildPool(signature: string, hostsRaw: string): Promise<UpstreamPool> {
  const entries: PoolEntry[] = []

  // 1) Built-in hosted credential — always present, always first.
  let builtinClient: ZaiClient | null = null
  let builtinError: string | null = null
  try {
    builtinClient = await ZAI.create()
  } catch (e) {
    builtinError = e instanceof Error ? e.message : String(e)
  }
  entries.push({
    id: 'builtin',
    label: 'hosted',
    kind: 'hosted',
    apiKey: null,
    client: builtinClient,
    clientError: builtinError,
    cooldownUntil: 0,
    failures: [],
    authCoolUntil: 0,
    lastUsedAt: 0,
  })

  // 2) Owner keys: multi-key setting first, legacy single key as fallback.
  const extraRaw = (await getSetting(SETTING_UPSTREAM_KEYS)) ?? ''
  const legacyKey = ((await getSetting(SETTING_UPSTREAM_KEY)) ?? '').trim()
  const legacyBase = ((await getSetting(SETTING_UPSTREAM_BASE)) ?? '').trim() || null

  const parsedExtra = parseOwnerKeyLines(extraRaw)
  const ownerCreds =
    parsedExtra.length > 0 ? parsedExtra : legacyKey ? [{ apiKey: legacyKey, baseUrl: legacyBase }] : []

  ownerCreds.forEach((cred, i) => {
    let client: ZaiClient | null = null
    let err: string | null = null
    try {
      client = makeOwnerClient(cred.apiKey, cred.baseUrl)
    } catch (e) {
      err = e instanceof Error ? e.message : String(e)
    }
    entries.push({
      id: `owner-${i + 1}`,
      label: `owner-${i + 1}`,
      kind: 'owner',
      apiKey: cred.apiKey,
      client,
      clientError: err,
      cooldownUntil: 0,
      failures: [],
      authCoolUntil: 0,
      lastUsedAt: 0,
    })
  })

  // 3) EXTRA Z.AI HOSTS (host-a, host-b, …) — the A↔B load pool. Each saved
  //    host URL is paired with the built-in account key (config file, or the
  //    legacy manual key as fallback). A host identical to the built-in one
  //    is skipped — the 'hosted' entry already covers it.
  const cfg = discoverConfig()
  const pairKey = cfg.apiKey ?? (legacyKey || null)
  const builtinBase = cfg.baseUrl
  const hosts = parseHostLines(hostsRaw).filter(
    (h) => !builtinBase || h.replace(/\/+$/, '').toLowerCase() !== builtinBase.toLowerCase()
  )

  hosts.forEach((host, i) => {
    let client: ZaiClient | null = null
    let err: string | null = null
    if (!pairKey) {
      err = 'No upstream API key found to pair with this host — save an Upstream API key in settings'
    } else {
      try {
        client = makeOwnerClient(pairKey, host)
      } catch (e) {
        err = e instanceof Error ? e.message : String(e)
      }
    }
    entries.push({
      id: `host-${i + 1}`,
      label: hostLabel(i),
      kind: 'host',
      apiKey: pairKey,
      baseUrl: host,
      client,
      clientError: err,
      cooldownUntil: 0,
      failures: [],
      authCoolUntil: 0,
      lastUsedAt: 0,
    })
  })

  const pool = new UpstreamPool(entries)
  cachedPool = { signature, pool }
  return pool
}

/**
 * Get the shared credential pool. Rebuilt automatically when the owner
 * edits upstream keys in the dashboard (signature = settings fingerprint).
 */
export async function getUpstreamPool(): Promise<UpstreamPool> {
  const extraRaw = (await getSetting(SETTING_UPSTREAM_KEYS)) ?? ''
  const legacyKey = ((await getSetting(SETTING_UPSTREAM_KEY)) ?? '').trim()
  const legacyBase = ((await getSetting(SETTING_UPSTREAM_BASE)) ?? '').trim()
  const hostsRaw = ((await getSetting(SETTING_UPSTREAM_HOSTS)) ?? '') + '|' + (process.env[ENV_UPSTREAM_HOSTS] ?? '')
  const signature = JSON.stringify({
    extraRaw,
    legacyKey: legacyKey ? maskSecret(legacyKey) : '',
    legacyBase,
    hosts: parseHostLines(hostsRaw),
  })

  if (cachedPool && cachedPool.signature === signature) return cachedPool.pool
  return buildPool(signature, hostsRaw)
}

/**
 * Legacy single-client accessor (kept for compatibility). Returns the
 * currently-healthiest credential's client.
 */
export async function getZAI(): Promise<ZaiClient> {
  const pool = await getUpstreamPool()
  const cred = pool.pick()
  if (cred.client) return cred.client
  throw new Error(cred.clientError ?? 'No upstream credential available')
}

export { maskSecret }
