// Stealth mode — never explain internals to the outside world.
// The owner sees everything (dashboard logs + server log); API responses,
// error text and deny pages stay generic so reverse engineers can't learn
// how the gateway works from what it says.

/** Owner debug metadata on streams (backend name, credential, fallback). */
export function streamMetaEnabled(): boolean {
  return process.env.PRIME_STREAM_META === '1'
}

/** Generic deny bodies — no mention of bots, guards, security or the gateway. */
export function denyBody(status: number): string {
  if (status === 429) return 'Too many requests.\n'
  if (status === 413) return 'Payload too large.\n'
  return 'Not found.\n'
}

/** Generic auth failure text (no dashboard hints, no product names). */
export const AUTH_REQUIRED_MSG = 'Authentication required.'
export const AUTH_INVALID_MSG = 'Invalid credentials.'
export function authLockedMessage(): string {
  return 'Too many attempts. Try again later.'
}
