import { PRIME_MODELS } from '@/lib/relay/models'

export const dynamic = 'force-dynamic'

/** Public model catalog (no secrets). */
export async function GET() {
  return Response.json({
    object: 'list',
    models: PRIME_MODELS.map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
      vision: m.vision,
      supports_tools: m.supportsTools,
      recommended_for_claude_code: m.id === 'glm-5.3',
    })),
  })
}
