/**
 * Update the owner login webhook (Setting key 'otpWebhook' — the exact key
 * src/lib/owner-auth.ts reads) and verify it by posting a short test message.
 *
 * Run with: bun scripts/set-webhook.ts <https url>
 * The stored URL is what every OTP login code is delivered to.
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

const url = (process.argv[2] ?? '').trim().replace(/\/+$/, '')

function isValid(u: string): boolean {
  try {
    const parsed = new URL(u)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

async function main() {
  if (!isValid(url)) {
    console.error('usage: bun scripts/set-webhook.ts <https url>')
    process.exit(1)
  }
  await prisma.setting.upsert({
    where: { key: 'otpWebhook' },
    update: { value: url },
    create: { key: 'otpWebhook', value: url },
  })
  console.log('saved login webhook:', `${url.slice(0, 30)}…${url.slice(-6)}`)

  // Verify the same way issueOtp delivers codes: generic JSON payload that
  // works with Discord ("content"), Slack ("text") and custom receivers.
  const message = 'Prime Gateway: login webhook updated — this is a test message.'
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: message, text: message, message, gateway: 'prime-gateway' }),
    signal: AbortSignal.timeout(10_000),
  })
  if (res.ok) {
    console.log(`test POST → HTTP ${res.status} OK — the webhook accepted the message (check Discord).`)
  } else {
    const body = await res.text().catch(() => '')
    console.error(`test POST → HTTP ${res.status} FAILED — webhook rejected the request. ${body.slice(0, 200)}`)
    process.exit(2)
  }
}

main()
  .catch((e) => {
    console.error('webhook update failed:', (e as Error).message)
    process.exit(1)
  })
  .finally(() => prisma.$disconnect())
