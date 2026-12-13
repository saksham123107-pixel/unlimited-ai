import { db } from '@/lib/db'
import { requireSession } from '@/lib/owner-auth'
import { isPlanId, planOf } from '@/lib/relay/plans'

export const dynamic = 'force-dynamic'

/** Change a key's plan (upgrade/downgrade) and/or rename it. Requires session. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSession()
  if (guard) return guard
  const { id } = await ctx.params
  const existing = await db.apiKey.findUnique({ where: { id } })
  if (!existing) {
    return Response.json({ error: 'Key not found.' }, { status: 404 })
  }
  let payload: { plan?: string; name?: string }
  try {
    payload = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  const data: { plan?: string; rateLimitRpm?: number; name?: string } = {}
  if (payload.plan !== undefined) {
    if (!isPlanId(payload.plan)) {
      return Response.json(
        { error: 'Unknown plan. Use free, pro, premium or unlimited.' },
        { status: 400 }
      )
    }
    const def = planOf(payload.plan)
    data.plan = def.id
    data.rateLimitRpm = def.rpm
  }
  if (payload.name !== undefined) {
    const name = payload.name.trim()
    if (!name || name.length > 60) {
      return Response.json({ error: 'Name must be 1-60 characters.' }, { status: 400 })
    }
    data.name = name
  }
  if (Object.keys(data).length === 0) {
    return Response.json({ error: 'Nothing to update.' }, { status: 400 })
  }
  const updated = await db.apiKey.update({ where: { id }, data })
  return Response.json({
    id: updated.id,
    name: updated.name,
    plan: planOf(updated.plan).id,
    rateLimitRpm: updated.rateLimitRpm,
    revoked: updated.revoked,
  })
}

/** Revoke an API key (kept in DB so historical logs stay intact). Requires session. */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireSession()
  if (guard) return guard
  const { id } = await ctx.params
  const existing = await db.apiKey.findUnique({ where: { id } })
  if (!existing) {
    return Response.json({ error: 'Key not found.' }, { status: 404 })
  }
  await db.apiKey.update({ where: { id }, data: { revoked: true } })
  return Response.json({ ok: true })
}
