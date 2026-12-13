import { db } from '@/lib/db'

export const dynamic = 'force-dynamic'

/**
 * Public (no session): the display base URL for the setup guide.
 * Returns only the owner-configured public URL — never any secret.
 */
export async function GET() {
  const row = await db.setting.findUnique({ where: { key: 'publicBaseUrl' } })
  return Response.json({ baseUrl: row?.value ?? null })
}
