import { db } from '@/lib/db'
import { cookies } from 'next/headers'

/**
 * Owner authentication for the dashboard ("1 person" gateway) — OTP via webhook.
 *
 * Flow: the owner registers a webhook URL once (setup). Every login sends a
 * 6-digit one-time code to that webhook (Discord/Slack/custom endpoint); the
 * owner reads it there and types it into the site. No password exists at all.
 *
 * - OTP: 6 digits, 5-minute expiry, single-use, max 5 wrong entries, resend
 *   cooldown, stored only as a SHA-256 hash keyed to the per-install secret.
 * - Brute force: per-IP in-memory lockout (5 failures -> 30s).
 * - Session: HMAC-signed expiry token in an http-only cookie ('cg_session').
 * The /v1 relay endpoints are NOT touched by this — they authenticate with
 * gateway API keys (sk-gw-…), never with the dashboard session.
 */

export const SESSION_COOKIE = 'cg_session'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

const SETTING_WEBHOOK = 'otpWebhook'
const SETTING_OTP = 'otpPending'
const SETTING_SECRET = 'sessionSecret'

const OTP_TTL_MS = 5 * 60 * 1000
const OTP_MAX_ATTEMPTS = 5
const OTP_RESEND_COOLDOWN_MS = 15_000

// ---------------- settings helpers ----------------

async function getSetting(key: string): Promise<string | null> {
  const row = await db.setting.findUnique({ where: { key } })
  return row?.value ?? null
}

async function setSetting(key: string, value: string): Promise<void> {
  await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
}

async function getSecret(): Promise<string> {
  const existing = await getSetting(SETTING_SECRET)
  if (existing) return existing
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const secret = toHex(bytes)
  await setSetting(SETTING_SECRET, secret)
  return secret
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

// ---------------- webhook ----------------

export function isSetupNeeded(): Promise<boolean> {
  return getSetting(SETTING_WEBHOOK).then((v) => !v)
}

export async function saveWebhook(url: string): Promise<void> {
  await setSetting(SETTING_WEBHOOK, url.trim().replace(/\/+$/, ''))
}

export async function getWebhook(): Promise<string | null> {
  return getSetting(SETTING_WEBHOOK)
}

/** Masked for display: https://discord.com/api/webhooks/1234…/abc-XYZ → first 30 + last 6 chars. */
export function maskUrl(url: string): string {
  if (url.length <= 40) return url
  return `${url.slice(0, 30)}…${url.slice(-6)}`
}

export function isValidWebhookUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

// ---------------- OTP ----------------

async function sha256(data: string): Promise<string> {
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(data).digest('hex')
}

interface PendingOtp {
  codeHash: string
  exp: number
  attempts: number
  lastSentAt: number
}

async function readPending(): Promise<PendingOtp | null> {
  const raw = await getSetting(SETTING_OTP)
  if (!raw) return null
  try {
    return JSON.parse(raw) as PendingOtp
  } catch {
    return null
  }
}

async function writePending(p: PendingOtp | null): Promise<void> {
  if (p === null) {
    await db.setting.deleteMany({ where: { key: SETTING_OTP } })
  } else {
    await setSetting(SETTING_OTP, JSON.stringify(p))
  }
}

export interface OtpIssueResult {
  ok: boolean
  error?: string
  retryInSec?: number
}

/** Generate an OTP, store its hash, and deliver it to the owner's webhook. */
export async function issueOtp(webhookUrl?: string): Promise<OtpIssueResult> {
  let url = await getWebhook()
  // Setup flow: first caller also registers the webhook.
  if (!url && webhookUrl) {
    if (!isValidWebhookUrl(webhookUrl)) {
      return { ok: false, error: 'Webhook URL must be a valid http(s) URL.' }
    }
    await saveWebhook(webhookUrl)
    url = await getWebhook()
  }
  if (!url) {
    return { ok: false, error: 'No webhook configured yet.' }
  }

  const now = Date.now()
  const pending = await readPending()
  if (pending && pending.lastSentAt + OTP_RESEND_COOLDOWN_MS > now) {
    return {
      ok: false,
      error: 'A code was just sent. Wait a moment before requesting another.',
      retryInSec: Math.ceil((pending.lastSentAt + OTP_RESEND_COOLDOWN_MS - now) / 1000),
    }
  }

  const code = String(Math.floor(100000 + Math.random() * 900000))
  const codeHash = await sha256(`${code}:${await getSecret()}`)
  await writePending({ codeHash, exp: now + OTP_TTL_MS, attempts: 0, lastSentAt: now })

  const message = `Prime Gateway login code: ${code} (expires in 5 minutes)`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // Generic payload: works with Discord ("content"), Slack ("text"),
        // and custom receivers ("code" / "message").
        content: message,
        text: message,
        message,
        code,
        gateway: 'prime-gateway',
        expiresAt: new Date(now + OTP_TTL_MS).toISOString(),
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      await writePending(null)
      // Surface Discord's own message ("Unknown Webhook", rate-limit text…)
      // so a dead webhook is diagnosable from the login screen alone.
      let detail = ''
      let webhookDeleted = false
      try {
        const body = (await res.json()) as { message?: string; code?: number }
        if (body?.message) detail = ` — ${body.message}`
        // Discord code 10015 = Unknown Webhook: the URL points at a webhook
        // that no longer exists. Clear the stored URL so the login screen
        // offers the claim form again — the owner can paste a fresh webhook
        // without touching the database.
        if (res.status === 404 || body?.code === 10015) webhookDeleted = true
      } catch {
        // Non-JSON body (proxy/HTML error page) — no detail to show.
      }
      if (webhookDeleted) {
        await db.setting.deleteMany({ where: { key: SETTING_WEBHOOK } })
        return {
          ok: false,
          error: `Webhook responded with 404${detail} — that webhook no longer exists (deleted in Discord?). Paste a NEW webhook URL on the login screen to re-register it.`,
        }
      }
      return {
        ok: false,
        error: `Webhook responded with ${res.status}${detail}. Check the webhook URL in your settings.`,
      }
    }
    return { ok: true }
  } catch (e) {
    await writePending(null)
    return {
      ok: false,
      error: `Could not reach the webhook (${(e as Error).message.slice(0, 80)}). Check the URL in your settings.`,
    }
  }
}

export type OtpVerifyResult =
  | { ok: true }
  | { ok: false; error: string; locked?: boolean }

/** Verify a typed OTP. Single-use; max 5 wrong attempts per issued code. */
export async function verifyOtp(code: string): Promise<OtpVerifyResult> {
  const pending = await readPending()
  if (!pending) {
    return { ok: false, error: 'No code pending — request a new one.' }
  }
  if (Date.now() > pending.exp) {
    await writePending(null)
    return { ok: false, error: 'Code expired — request a new one.' }
  }
  const hash = await sha256(`${code.trim()}:${await getSecret()}`)
  if (hash !== pending.codeHash) {
    const attempts = pending.attempts + 1
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await writePending(null)
      return { ok: false, error: 'Too many wrong codes — request a new one.', locked: true }
    }
    await writePending({ ...pending, attempts })
    return {
      ok: false,
      error: `Wrong code (${OTP_MAX_ATTEMPTS - attempts} attempts left).`,
    }
  }
  await writePending(null)
  return { ok: true }
}

// ---------------- session token ----------------

const SESSION_RENEW_AFTER_MS = 24 * 60 * 60 * 1000 // renew once per day of activity

async function hmac(data: string): Promise<string> {
  const { createHmac } = await import('node:crypto')
  const secret = await getSecret()
  return createHmac('sha256', secret).update(data).digest('hex')
}

/**
 * Token format: `<exp>.<iat>.<sig>` where sig = HMAC(secret, `cg:<exp>:<iat>`).
 * The legacy one-time format `<exp>.<sig>` (no iat) is still accepted so
 * sessions issued before this change don't get kicked out.
 */
async function createToken(iat = Date.now()): Promise<string> {
  const exp = iat + SESSION_TTL_MS
  const sig = await hmac(`cg:${exp}:${iat}`)
  return `${exp}.${iat}.${sig}`
}

async function verifyToken(token: string | undefined): Promise<boolean> {
  if (!token) return false
  const parts = token.split('.')
  if (parts.length === 3) {
    const [expRaw, iatRaw, sig] = parts
    const exp = Number(expRaw)
    const iat = Number(iatRaw)
    if (!Number.isFinite(exp) || !Number.isFinite(iat) || !sig) return false
    if (exp < Date.now()) return false
    const expected = await hmac(`cg:${exp}:${iat}`)
    if (expected.length !== sig.length) return false
    let diff = 0
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i)
    return diff === 0
  }
  if (parts.length === 2) {
    const [expRaw, sig] = parts
    const exp = Number(expRaw)
    if (!Number.isFinite(exp) || exp < Date.now() || !sig) return false
    const expected = await hmac(`cg:${exp}`)
    if (expected.length !== sig.length) return false
    let diff = 0
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i)
    return diff === 0
  }
  return false
}

async function setSessionCookie(token: string): Promise<void> {
  const store = await cookies()
  store.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS / 1000,
    // No `secure` flag so the session also works on plain-http previews;
    // tokens are HMAC-signed and expire after 7 days regardless.
  })
}

export async function startSession(): Promise<void> {
  await setSessionCookie(await createToken())
}

/** Token age in ms, or null if unparseable/legacy. */
function tokenAge(token: string | undefined): number | null {
  if (!token) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const iat = Number(parts[1])
  if (!Number.isFinite(iat)) return null
  return Math.max(0, Date.now() - iat)
}

export async function endSession(): Promise<void> {
  const store = await cookies()
  store.delete(SESSION_COOKIE)
}

export async function isAuthenticated(): Promise<boolean> {
  const store = await cookies()
  return verifyToken(store.get(SESSION_COOKIE)?.value)
}

/**
 * Sliding session: valid token → true; and if the token is older than 24h,
 * re-issue a fresh 7-day cookie so a daily-active owner never sees the login
 * screen again (only >7 days of silence forces a new login).
 */
export async function maybeRenewSession(): Promise<boolean> {
  const store = await cookies()
  const token = store.get(SESSION_COOKIE)?.value
  if (!token || !(await verifyToken(token))) return false
  const age = tokenAge(token)
  if (age === null || age >= SESSION_RENEW_AFTER_MS) {
    await setSessionCookie(await createToken())
  }
  return true
}

/** Guard for dashboard API routes: returns a 401 Response when not signed in. */
export async function requireSession(): Promise<Response | null> {
  if (await maybeRenewSession()) return null
  return Response.json({ error: 'Unauthorized. Sign in to the dashboard.' }, { status: 401 })
}

export async function destroyAllSessions(): Promise<void> {
  // Rotating the secret invalidates every issued token.
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  await setSetting(SETTING_SECRET, toHex(bytes))
}

// ---------------- antibot helpers ----------------

/** Honeypot: real users never see/fill this field. Returns true if bot-like. */
export function honeypotTripped(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

// ---------------- brute-force lockout (per IP, in-memory) ----------------

const MAX_FAILS = 5
const LOCK_MS = 30_000
const fails = new Map<string, { count: number; lockedUntil: number }>()

export function clientIp(req: Request): string {
  const fwd = req.headers.get('x-forwarded-for')
  if (fwd) return fwd.split(',')[0].trim()
  return req.headers.get('x-real-ip') ?? 'local'
}

export function isLocked(ip: string): { locked: boolean; retryInSec: number } {
  const entry = fails.get(ip)
  if (!entry) return { locked: false, retryInSec: 0 }
  const now = Date.now()
  if (entry.lockedUntil > now) {
    return { locked: true, retryInSec: Math.ceil((entry.lockedUntil - now) / 1000) }
  }
  if (entry.lockedUntil !== 0 && entry.lockedUntil + LOCK_MS < now) fails.delete(ip)
  return { locked: false, retryInSec: 0 }
}

export function recordFailure(ip: string): void {
  const entry = fails.get(ip) ?? { count: 0, lockedUntil: 0 }
  entry.count += 1
  if (entry.count >= MAX_FAILS) {
    entry.lockedUntil = Date.now() + LOCK_MS
    entry.count = 0
  }
  fails.set(ip, entry)
}

export function clearFailures(ip: string): void {
  fails.delete(ip)
}
