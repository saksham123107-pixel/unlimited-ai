// Security headers applied to EVERY response (dashboard, API, denials).
// CSP is dev-safe: Next dev HMR needs inline + eval; still locks down
// framing (clickjacking), objects, base-uri and form-action.

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

export function securityHeaders(): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
    // Cloudflare's new AI-scraper signal + keep the private gateway unindexed.
    'x-robots-tag': 'noindex, noai, noimageai',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'content-security-policy': CSP,
  }
}

/** Stamp all security headers onto a response-like object. */
export function applySecurityHeaders(res: { headers: { set(key: string, value: string): void } }): void {
  for (const [k, v] of Object.entries(securityHeaders())) res.headers.set(k, v)
}
