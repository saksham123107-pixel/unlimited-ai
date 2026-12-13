import {
  clientIp,
  honeypotTripped,
  isLocked,
  isSetupNeeded,
  issueOtp,
} from '@/lib/owner-auth'

export const dynamic = 'force-dynamic'

/**
 * Request a login OTP.
 * - Setup (first run): body may include the webhookUrl to register.
 * - Login: no body needed; the code goes to the registered webhook.
 */
export async function POST(req: Request) {
  const ip = clientIp(req)
  const lock = isLocked(ip)
  if (lock.locked) {
    return Response.json(
      { error: `Too many attempts. Try again in ${lock.retryInSec}s.` },
      { status: 429 }
    )
  }
  let payload: { webhookUrl?: string; website?: string }
  try {
    payload = await req.json()
  } catch {
    payload = {}
  }
  if (honeypotTripped(payload.website)) {
    return Response.json({ error: 'Request rejected.' }, { status: 400 })
  }

  const setupNeeded = await isSetupNeeded()
  const webhookUrl = (payload.webhookUrl ?? '').trim()
  if (setupNeeded && !webhookUrl) {
    return Response.json(
      { error: 'First run: enter the webhook URL that should receive your login codes.' },
      { status: 400 }
    )
  }

  const result = await issueOtp(setupNeeded ? webhookUrl : undefined)
  if (!result.ok) {
    // A resend-cooldown 429 is impatience, not a credential failure — only
    // wrong codes (session route) feed the brute-force lockout.
    return Response.json(
      { error: result.error, retryInSec: result.retryInSec },
      { status: result.retryInSec ? 429 : 502 }
    )
  }
  return Response.json({ ok: true, setupNeeded })
}
