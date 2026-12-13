import { endSession } from '@/lib/owner-auth'

export const dynamic = 'force-dynamic'

/** Sign out (clears the session cookie). */
export async function POST() {
  await endSession()
  return Response.json({ ok: true })
}
