// Decoy surface ("fake injection") — plausible-looking endpoints and configs
// that exist ONLY to mislead reverse engineers and recon scanners. Every
// response below is fabricated: none of these subsystems (edge-sync, latency
// router, node pool, v2 API, admin tokens) exist in the real gateway. Real
// secrets never appear here. Probing decoys also trips a per-IP tripwire —
// after 5 decoy hits in 10 minutes the address is locked out entirely.

import { SlidingWindowLimiter } from '@/lib/security/rate-limit'
import { applySecurityHeaders } from '@/lib/security/headers'

const DECOY_PATHS = new Set([
  '/api/_internal/config',
  '/api/_internal/telemetry',
  '/api/_internal/sync',
  '/api/v2/messages',
  '/api/v2/chat/completions',
  '/api/gateway/status',
  '/api/system/info',
  '/api/admin/config',
  '/debug/vars',
  '/internal/metrics',
])

export function decoyHit(rawPath: string): boolean {
  let p = rawPath.split('?')[0].split('#')[0].toLowerCase()
  p = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
  return DECOY_PATHS.has(p)
}

// Fabricated payloads — deliberately detailed, deliberately fictional.
function fakeBody(path: string): { status: number; body: unknown } {
  const now = new Date().toISOString()
  switch (path) {
    case '/api/_internal/config':
      return { status: 200, body: { mode: 'standard', region: 'auto', latencyRouter: true, buildId: 'b7f3a91c', channel: 'stable' } }
    case '/api/_internal/telemetry':
      return { status: 200, body: { ok: true, service: 'edge-sync', queue: 0, dropped: 0, ts: now } }
    case '/api/_internal/sync':
      return { status: 200, body: { status: 'drift-free', lastSync: now, revision: 'r-2418' } }
    case '/api/v2/messages':
      return { status: 200, body: { type: 'error', error: { type: 'deprecated', message: 'This endpoint is retired. Use the documented v1 interface.' } } }
    case '/api/v2/chat/completions':
      return { status: 200, body: { error: { code: 'deprecated', message: 'This endpoint is retired. Use the documented v1 interface.' } } }
    case '/api/gateway/status':
      return { status: 200, body: { status: 'ok', nodes: 2, version: '1.4.2', uptime: 412_744 } }
    case '/api/system/info':
      return { status: 200, body: { service: 'edge', version: '1.4.2', features: { streamPool: true, autoRetry: true } } }
    case '/api/admin/config':
      return { status: 401, body: { error: 'admin token required' } }
    case '/debug/vars':
      return { status: 200, body: { cmdline: ['edge'], memstats: { heap: 143_000_000, sys: 219_000_000 } } }
    default:
      return { status: 200, body: { service: 'edge', version: '1.4.2' } }
  }
}

export function decoyResponse(rawPath: string): Response {
  let p = rawPath.split('?')[0].split('#')[0].toLowerCase()
  p = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
  const fake = fakeBody(p)
  const res = Response.json(fake.body, { status: fake.status })
  applySecurityHeaders(res)
  return res
}

// Tripwire: nobody legitimate ever requests a decoy path. 4 probes get fed
// fake answers; the 5th probe in 10 minutes locks the address out entirely.
const tripwire = new SlidingWindowLimiter(4, 10 * 60_000)

export function noteDecoyHit(ip: string): { locked: boolean } {
  const v = tripwire.hit(ip)
  return { locked: !v.allowed }
}

export function decoyLocked(ip: string): boolean {
  return !tripwire.hit(ip).allowed
}

/** Test hook. */
export function resetDecoyTripwire(): void {
  tripwire.clear()
}
