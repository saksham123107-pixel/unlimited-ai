import { db } from '@/lib/db'
import type { ApiKey } from '@prisma/client'
import { authFailLimit } from '@/lib/security/rate-limit'
import { AUTH_INVALID_MSG, AUTH_REQUIRED_MSG, authLockedMessage } from '@/lib/security/stealth'

/** First forwarded address for a request (proxy chain aware). */
function clientIpOf(req: Request): string {
  const fwd = req.headers.get('x-forwarded-for')
  if (fwd) {
    const first = fwd.split(',')[0]?.trim()
    if (first) return first
  }
  return req.headers.get('x-real-ip')?.trim() || 'unknown'
}

/** Extract the API key from x-api-key or Authorization: Bearer headers. */
export function extractApiKey(req: Request): string | null {
  const x = req.headers.get('x-api-key')
  if (x && x.trim()) return x.trim()
  const auth = req.headers.get('authorization')
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim()
  }
  return null
}

export type AuthResult =
  | { ok: true; apiKey: ApiKey }
  | { ok: false; status: number; message: string }

export async function authenticateRequest(req: Request): Promise<AuthResult> {
  const ip = clientIpOf(req)
  const raw = extractApiKey(req)
  if (!raw || (await lookupInvalid(raw))) {
    // Brute-force lockout: 12 failed authentications in 10 minutes from one
    // address → that address only gets 429 until the window cools (valid keys
    // still pass — the lock only gates the FAILURE path).
    const gate = authFailLimit().hit(ip)
    if (!gate.allowed) {
      return {
        ok: false,
        status: 429,
        // STEALTH: no attempt counts, no lock duration, no product names.
        message: authLockedMessage(),
      }
    }
    return {
      ok: false,
      status: 401,
      message: raw ? AUTH_INVALID_MSG : AUTH_REQUIRED_MSG,
    }
  }
  // Valid key — the address earned a clean slate again.
  authFailLimit().clear(ip)
  return { ok: true, apiKey: (await db.apiKey.findUnique({ where: { key: raw } }))! }
}

async function lookupInvalid(raw: string): Promise<boolean> {
  const key = await db.apiKey.findUnique({ where: { key: raw } })
  return !key || key.revoked
}

/** Anthropic-style error payload. */
export function anthropicError(type: string, message: string, status: number): Response {
  return Response.json({ type: 'error', error: { type, message } }, { status })
}

/** Generate a new gateway API key: sk-gw-<48 hex chars>. */
export function generateApiKey(): { key: string; prefix: string } {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  const key = `sk-gw-${hex}`
  const prefix = `${key.slice(0, 10)}...${key.slice(-4)}`
  return { key, prefix }
}
