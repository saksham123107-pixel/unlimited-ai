import { db } from '@/lib/db'
import { requireSession } from '@/lib/owner-auth'

export const dynamic = 'force-dynamic'

/** Recent relayed requests + usage stats for the dashboard. Requires session. */
export async function GET() {
  const guard = await requireSession()
  if (guard) return guard
  const [logs, totalRequests, activeKeys, totalTokens, day] = await Promise.all([
    db.requestLog.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
    db.requestLog.count(),
    db.apiKey.count({ where: { revoked: false } }),
    db.requestLog.aggregate({
      _sum: { inputTokens: true, outputTokens: true },
    }),
    db.requestLog.aggregate({
      _sum: { inputTokens: true, outputTokens: true },
      _count: true,
      where: {
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    }),
  ])

  return Response.json({
    logs: logs.map((l) => ({
      id: l.id,
      keyName: l.keyName,
      endpoint: l.endpoint,
      model: l.model,
      stream: l.stream,
      inputTokens: l.inputTokens,
      outputTokens: l.outputTokens,
      durationMs: l.durationMs,
      status: l.status,
      error: l.error,
      createdAt: l.createdAt,
    })),
    stats: {
      totalRequests,
      activeKeys,
      tokensTotal: (totalTokens._sum.inputTokens ?? 0) + (totalTokens._sum.outputTokens ?? 0),
      requests24h: day._count,
      tokens24h: (day._sum.inputTokens ?? 0) + (day._sum.outputTokens ?? 0),
    },
  })
}
