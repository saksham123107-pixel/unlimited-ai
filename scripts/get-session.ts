/** One-shot: login through OTP with a local webhook receiver, print the session cookie. */
const BASE = 'http://localhost:3000'
const WEBHOOK_URL = 'http://localhost:9993/hook'
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
let code: string | null = null

const receiver = Bun.serve({
  port: 9993,
  async fetch(req) {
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
  update: { value: WEBHOOK_URL },
  create: { key: 'otpWebhook', value: WEBHOOK_URL },
})

try {
  await fetch(`${BASE}/api/auth/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ website: '' }),
  })
  const deadline = Date.now() + 8000
  while (Date.now() < deadline && !code) await new Promise((r) => setTimeout(r, 200))
  if (!code) throw new Error('no OTP')
  const res = await fetch(`${BASE}/api/auth/session`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, website: '' }),
  })
  const setCookie = res.headers.getSetCookie?.() ?? []
  const raw = setCookie.find((c: string) => c.startsWith('cg_session='))
  if (!raw) throw new Error('no session cookie: ' + res.status)
  console.log('SESSION=' + raw.split(';')[0].split('=').slice(1).join('='))
} finally {
  receiver.stop(true)
  if (saved === null) await prisma.setting.deleteMany({ where: { key: 'otpWebhook' } })
  else
    await prisma.setting.upsert({
      where: { key: 'otpWebhook' },
      update: { value: saved },
      create: { key: 'otpWebhook', value: saved },
    })
  await prisma.$disconnect()
}
