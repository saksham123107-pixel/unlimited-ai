/**
 * Reset test data in the gateway database WITHOUT touching owner setup:
 * - deletes test API keys and request logs
 * - clears any pending OTP (frees the resend cooldown)
 * - PRESERVES: the login webhook, session secret, upstream API key,
 *   public base URL — so the owner's login and setup survive.
 * Run with: bun scripts/cleanup-test-data.ts
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

async function main() {
  const keys = await prisma.apiKey.deleteMany({})
  const logs = await prisma.requestLog.deleteMany({})
  const otp = await prisma.setting.deleteMany({ where: { key: 'otpPending' } })
  console.log(`cleaned: ${keys.count} api keys, ${logs.count} request logs, ${otp.count} pending otp`)
  console.log('preserved: otpWebhook, sessionSecret, upstream settings, publicBaseUrl')
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(() => prisma.$disconnect())
