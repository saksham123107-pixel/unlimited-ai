// Prime AI Gateway edge gate — Cloudflare-style protection INSIDE the app
// (the public URL is Z.ai-hosted, so no real Cloudflare zone can sit in
// front; this proxy gives the same protections at the edge of Next.js).
//
// Owner: "no ai nothing, use cloudflare antibot anti ai, full security increase".
//
// Order of checks (fail fast, cheapest first):
//   1. AI crawlers / SEO scrapers / exploit-tool UAs  → 403 everywhere
//   2. Script UAs + empty UA on the website surface   → 403 (browser-only)
//   3. Honeypot scanner paths (.env, wp-admin, …)     → tarpit + 403
//   4. Per-IP sliding-window rate limits (web / api)  → 429 + Retry-After
//   5. Oversized request bodies on /v1/*              → 413
//   6. Every response (pass or deny) gets security headers.
//
// Env knobs: PRIME_API_RPM (120), PRIME_WEB_RPM (90),
//            PRIME_MAX_BODY_BYTES (25 MiB), PRIME_TARPIT_MS (900, 0=off).

import { NextRequest, NextResponse } from 'next/server'
import { classifyBotUa, looksLikeScriptClient } from '@/lib/security/bots'
import { apiLimit, webLimit } from '@/lib/security/rate-limit'
import { honeypotHit } from '@/lib/security/honeypot'
import { decoyHit, decoyResponse, noteDecoyHit } from '@/lib/security/decoy'
import { applySecurityHeaders } from '@/lib/security/headers'
import { denyBody } from '@/lib/security/stealth'

function clientIp(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for')
  if (fwd) {
    const first = fwd.split(',')[0]?.trim()
    if (first) return first
  }
  return req.headers.get('x-real-ip')?.trim() || 'unknown'
}

function envInt(name: string, dflt: number): number {
  const raw = process.env[name]
  if (!raw) return dflt
  const n = parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : dflt
}

function deny(req: NextRequest, status: number, tag: string, extra?: Record<string, string>): NextResponse {
  // STEALTH: the response body is generic — no bot names, no guard tags, no
  // mention that protection exists. The detailed tag goes to the server log
  // only (owner visibility), never to the attacker.
  const res = new NextResponse(denyBody(status), {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...(extra ?? {}) },
  })
  applySecurityHeaders(res)
  console.log(`[prime-guard] ${tag} ${status} ip=${clientIp(req)} ua="${req.headers.get('user-agent') ?? ''}" path=${req.nextUrl.pathname}`)
  return res
}

function isApiSurface(pathname: string): boolean {
  return pathname.startsWith('/v1/') || pathname.startsWith('/api/')
}

async function handle(req: NextRequest): Promise<NextResponse> {
  const { pathname } = req.nextUrl
  const ua = req.headers.get('user-agent') ?? ''

  // 1. Known AI crawlers, SEO scrapers and exploit tools → 403 on EVERY route.
  const verdict = classifyBotUa(ua)
  if (verdict.blocked) {
    return deny(req, 403, `bot-${verdict.kind}:${verdict.name}`)
  }

  // 2. Website / dashboard is browser-only (curl, python, wget, empty UA…).
  //    The API surface stays open here — auth + rate limits protect it.
  if (!isApiSurface(pathname) && looksLikeScriptClient(ua)) {
    return deny(req, 403, 'script-client-website')
  }

  // 3. Honeypot: scanner paths waste a little of the attacker's time, then 403.
  if (honeypotHit(pathname)) {
    const tarpitMs = envInt('PRIME_TARPIT_MS', 900)
    if (tarpitMs > 0) await new Promise((r) => setTimeout(r, tarpitMs))
    return deny(req, 403, 'honeypot')
  }

  // 3b. DECOY SURFACE ("fake injection"): recon targets serve fabricated
  //     responses (edge-sync, latency router, v2 API — none of it real).
  //     Repeat probing locks the address out entirely.
  if (decoyHit(pathname)) {
    const ip = clientIp(req)
    const decoy = noteDecoyHit(ip)
    console.log(`[prime-decoy] ${status(decoy)} ip=${ip} path=${pathname}`)
    if (decoy.locked) return deny(req, 403, 'decoy-lock')
    return decoyResponse(pathname)
  }

  // 4. Per-IP rate limits: API bucket for /v1/* + /api/*, web bucket otherwise.
  const limiter = isApiSurface(pathname) ? apiLimit() : webLimit()
  const rate = limiter.hit(clientIp(req))
  if (!rate.allowed) {
    return deny(req, 429, 'rate-limit', { 'retry-after': String(rate.retryAfterSec) })
  }

  // 5. Body-size ceiling on the API (blocks giant-payload abuse early).
  const maxBody = envInt('PRIME_MAX_BODY_BYTES', 25 * 1024 * 1024)
  const contentLength = Number(req.headers.get('content-length') ?? 0)
  if (pathname.startsWith('/v1/') && contentLength > maxBody) {
    return deny(req, 413, 'payload-too-large')
  }

  // 6. Through — every response carries the security header set.
  const res = NextResponse.next()
  applySecurityHeaders(res)
  return res
}

// Next 16 proxy convention: default export. (A second named export of the
// same function made every pass-through request 500 in Turbopack dev.)
export default handle

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|logo.svg).*)'],
}

function status(decoy: { locked: boolean }): string {
  return decoy.locked ? 'LOCKED' : 'fed'
}
