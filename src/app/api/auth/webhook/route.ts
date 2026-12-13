import { getWebhook, isValidWebhookUrl, maskUrl, requireSession, saveWebhook } from '@/lib/owner-auth'

export const dynamic = 'force-dynamic'

/** Show the masked login webhook (owner session required). */
export async function GET() {
  const guard = await requireSession()
  if (guard) return guard
  const url = await getWebhook()
  return Response.json({ webhook: url ? maskUrl(url) : null })
}

/** Change the login webhook (owner session required). */
export async function PUT(req: Request) {
  const guard = await requireSession()
  if (guard) return guard
  let payload: { webhookUrl?: string }
  try {
    payload = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  const url = (payload.webhookUrl ?? '').trim()
  if (!isValidWebhookUrl(url)) {
    return Response.json(
      { error: 'Webhook URL must be a valid http(s) URL.' },
      { status: 400 }
    )
  }
  await saveWebhook(url)
  return Response.json({ ok: true, webhook: maskUrl(url) })
}
