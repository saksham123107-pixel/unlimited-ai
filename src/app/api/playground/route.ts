import { getZAI } from '@/lib/relay/ai'
import { PRIME_IDENTITY_PROMPT } from '@/lib/relay/prime'
import { requireSession } from '@/lib/owner-auth'
import { resolvePrimeModel } from '@/lib/relay/models'
import { withUpstreamRetry, withUpstreamSlot } from '@/lib/relay/upstream-resilience'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

interface PlaygroundMessage {
  role: 'user' | 'assistant'
  content: string
}

/** Direct chat for the built-in playground (owner only, session required). */
export async function POST(req: Request) {
  const guard = await requireSession()
  if (guard) return guard
  let payload: { messages?: PlaygroundMessage[]; model?: string }
  try {
    payload = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const incoming = Array.isArray(payload.messages) ? payload.messages : []
  if (incoming.length === 0) {
    return Response.json({ error: 'messages array is required.' }, { status: 400 })
  }
  // Keep only the last 16 turns of plain text.
  const messages = incoming
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-16)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 24000) }))

  const entry = resolvePrimeModel(payload.model)
  const withIdentity = [
    { role: 'system' as const, content: PRIME_IDENTITY_PROMPT },
    ...messages,
  ]

  try {
    const zai = await getZAI()
    // Same fast retry + concurrency gate as the relay — the playground no
    // longer stalls for ages when the shared backend is busy.
    type Completion = { choices?: { message?: { content?: string } } } | undefined
    const completion = await withUpstreamSlot<Completion>(() =>
      withUpstreamRetry<Completion>(() =>
        entry.vision
          ? zai.chat.completions.createVision({
              model: entry.backend!,
              messages: withIdentity,
              thinking: { type: 'disabled' },
            })
          : zai.chat.completions.create({
              ...(entry.backend ? { model: entry.backend } : {}),
              messages: withIdentity,
              thinking: { type: 'disabled' },
            })
      )
    )
    const content = completion?.choices?.[0]?.message?.content ?? ''
    return Response.json({ content, model: entry.id })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return Response.json({ error: `Model call failed: ${message}` }, { status: 502 })
  }
}
