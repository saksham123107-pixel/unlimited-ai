import {
  clearFailures,
  clientIp,
  honeypotTripped,
  isLocked,
  isSetupNeeded,
  maybeRenewSession,
  recordFailure,
  startSession,
  verifyOtp,
} from '@/lib/owner-auth'

export const dynamic = 'force-dynamic'

/**
 * Session status for the client gate: { setupNeeded, authenticated }.
 * Uses the sliding-session check, so an old token gets refreshed on visit.
 */
export async function GET() {
  let authenticated = false
  try {
    authenticated = await maybeRenewSession()
  } catch {
    authenticated = false
  }
  return Response.json({
    setupNeeded: await isSetupNeeded(),
    authenticated,
  })
}

/** Verify a typed OTP and open a session. */
export async function PUT(req: Request) {
  const ip = clientIp(req)
  const lock = isLocked(ip)
  if (lock.locked) {
    return Response.json(
      { error: `Too many attempts. Try again in ${lock.retryInSec}s.` },
      { status: 429 }
    )
  }
  let payload: { code?: string; website?: string }
  try {
    payload = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  if (honeypotTripped(payload.website)) {
    return Response.json({ error: 'Request rejected.' }, { status: 400 })
  }
  const result = await verifyOtp(payload.code ?? '')
  if (!result.ok) {
    recordFailure(ip)
    return Response.json({ error: result.error }, { status: result.locked ? 429 : 401 })
  }
  clearFailures(ip)
  await startSession()
  return Response.json({ ok: true })
}
