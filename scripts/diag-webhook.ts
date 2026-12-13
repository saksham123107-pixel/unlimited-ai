/**
 * Diagnose the login webhook: show the stored value (masked) and POST a test
 * message to it, printing Discord's response body so 404s ("Unknown Webhook")
 * are visible. Optionally also probes a second URL passed as argv[1].
 * Run with: bun scripts/diag-webhook.ts [extra-url]
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

function mask(u: string): string {
  return u.length <= 40 ? u : `${u.slice(0, 30)}…${u.slice(-6)}`
}

async function probe(label: string, url: string): Promise<void> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'Prime Gateway webhook diagnostic ping', text: 'Prime Gateway webhook diagnostic ping' }),
      signal: AbortSignal.timeout(10_000),
    })
    const body = await res.text().catch(() => '')
    console.log(`${label}: HTTP ${res.status} ${res.ok ? 'OK' : 'FAILED'} — ${body.slice(0, 200) || '(empty body)'}`)
  } catch (e) {
    console.log(`${label}: TRANSPORT ERROR — ${(e as Error).message.slice(0, 120)}`)
  }
}

async function main() {
  const stored = await prisma.setting.findUnique({ where: { key: 'otpWebhook' } })
  if (!stored?.value) {
    console.log('stored otpWebhook: NONE — nothing configured')
  } else {
    console.log(`stored otpWebhook: ${mask(stored.value)} (length ${stored.value.length})`)
    await probe('stored URL', stored.value)
  }
  const extra = (process.argv[2] ?? '').trim()
  if (extra) {
    console.log(`argv URL: ${mask(extra)} (length ${extra.length})`)
    await probe('argv URL', extra)
  }
}

main()
  .catch((e) => {
    console.error('diag failed:', (e as Error).message)
    process.exit(1)
  })
  .finally(() => prisma.$disconnect())
