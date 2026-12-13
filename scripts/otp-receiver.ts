/** Local OTP receiver for browser login test. Prints the code when /code is polled. */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
let code: string | null = null

const receiver = Bun.serve({
  port: 9994,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/code') {
      const deadline = Date.now() + 8000
      while (Date.now() < deadline && !code) await new Promise((r) => setTimeout(r, 200))
      return Response.json({ code })
    }
    if (req.method === 'POST') {
      try {
        const b = (await req.json()) as { code?: string }
        if (b.code) code = String(b.code)
      } catch {}
    }
    return Response.json({ ok: true })
  },
})

const row = await prisma.setting.findUnique({ where: { key: 'otpWebhook' } })
const saved = row?.value ?? null
await prisma.setting.upsert({
  where: { key: 'otpWebhook' },
  update: { value: 'http://localhost:9994/hook' },
  create: { key: 'otpWebhook', value: 'http://localhost:9994/hook' },
})
console.log('READY (webhook swapped to local receiver)')

process.on('SIGINT', async () => {
  if (saved === null) await prisma.setting.deleteMany({ where: { key: 'otpWebhook' } })
  else
    await prisma.setting.upsert({
      where: { key: 'otpWebhook' },
      update: { value: saved },
      create: { key: 'otpWebhook', value: saved },
    })
  await prisma.$disconnect()
  receiver.stop(true)
  process.exit(0)
})
setInterval(() => {}, 10000)
