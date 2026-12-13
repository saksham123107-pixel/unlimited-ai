import { db } from '@/lib/db'
import { generateApiKey } from '@/lib/relay/auth'
import { requireSession } from '@/lib/owner-auth'
import { isPlanId, planOf, type PlanId } from '@/lib/relay/plans'

export const dynamic = 'force-dynamic'

/** List all API keys (newest first) with usage counts. Requires owner session. */
export async function GET() {
  const guard = await requireSession()
  if (guard) return guard
  const keys = await db.apiKey.findMany({
    orderBy: { createdAt: 'desc' },
    include: { _count: { select: { logs: true } } },
  })
  return Response.json({
    keys: keys.map((k) => ({
      id: k.id,
      name: k.name,
      key: k.key,
      prefix: k.prefix,
      plan: planOf(k.plan).id,
      rateLimitRpm: k.rateLimitRpm,
      revoked: k.revoked,
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt,
      requestCount: k._count.logs,
    })),
  })
}

/** Create a new API key on a plan. The full key is returned once and stored so
 *  the owner can reveal it again from the dashboard (personal gateway). */
export async function POST(req: Request) {
  const guard = await requireSession()
  if (guard) return guard
  let payload: { name?: string; plan?: string; rateLimitRpm?: number }
  try {
    payload = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  const name = (payload.name || '').trim() || 'My key'
  if (name.length > 60) {
    return Response.json({ error: 'Name is too long (max 60 chars).' }, { status: 400 })
  }
  // Plan drives the rate limit; a legacy/absolute rateLimitRpm is still honoured.
  const plan: PlanId = isPlanId(payload.plan) ? payload.plan : 'free'
  const planDef = planOf(plan)
  const rateLimitRpm =
    typeof payload.rateLimitRpm === 'number' && Number.isFinite(payload.rateLimitRpm) && payload.rateLimitRpm > 0
      ? Math.min(Math.floor(payload.rateLimitRpm), 1000)
      : planDef.rpm
  const { key, prefix } = generateApiKey()
  const created = await db.apiKey.create({
    data: { name, key, prefix, plan: planDef.id, rateLimitRpm },
  })
  return Response.json(
    {
      id: created.id,
      name: created.name,
      key: created.key,
      prefix: created.prefix,
      plan: planDef.id,
      rateLimitRpm: created.rateLimitRpm,
      revoked: created.revoked,
      createdAt: created.createdAt,
      lastUsedAt: null,
      requestCount: 0,
    },
    { status: 201 }
  )
}
