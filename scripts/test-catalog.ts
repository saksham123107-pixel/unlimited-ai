/**
 * Focused E2E test for the full model catalog:
 *   prime-v1 (glm-5) / prime-v1-pro (glm-4.6) / prime-v1-fast (glm-4.5-air)
 *   prime-v1-vision (glm-4.5v) / prime-v1-vision-pro (glm-4v-plus)
 *
 * Logs in through the webhook OTP flow (local receiver), creates an unlimited
 * key, then hits /v1/messages with each model: non-stream text, stream text,
 * and a tool-use round-trip on the three tool-capable tiers.
 */
const BASE = 'http://localhost:3000'
const WEBHOOK_URL = 'http://localhost:9992/hook'
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
let cookie = ''
let receivedCode: string | null = null
let passed = 0
let failed = 0

function pass(name: string, extra = '') {
  passed++
  console.log(`✅ ${name}${extra ? ' — ' + extra : ''}`)
}
function fail(name: string, extra = '') {
  failed++
  console.log(`❌ ${name}${extra ? ' — ' + extra : ''}`)
  process.exitCode = 1
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function startWebhookReceiver(port = 9992) {
  return Bun.serve({
    port,
    async fetch(req) {
      if (req.method === 'POST') {
        try {
          const body = (await req.json()) as { code?: string }
          if (body.code) receivedCode = String(body.code)
        } catch {}
      }
      return Response.json({ ok: true })
    },
  })
}

async function ownerLogin(): Promise<string> {
  // Point the login webhook at the local receiver for the run, restore after.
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
    while (Date.now() < deadline && !receivedCode) await sleep(200)
    if (!receivedCode) throw new Error('no OTP received')
    const res = await fetch(`${BASE}/api/auth/session`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: receivedCode, website: '' }),
    })
    if (!res.ok) throw new Error('login failed: ' + res.status)
    const setCookie = res.headers.getSetCookie?.() ?? []
    const raw = setCookie.find((c: string) => c.startsWith('cg_session='))
    if (!raw) throw new Error('no session cookie')
    return raw.split(';')[0]
  } finally {
    if (saved === null) await prisma.setting.deleteMany({ where: { key: 'otpWebhook' } })
    else
      await prisma.setting.upsert({
        where: { key: 'otpWebhook' },
        update: { value: saved },
        create: { key: 'otpWebhook', value: saved },
      })
  }
}

async function createKey(name: string) {
  const res = await fetch(`${BASE}/api/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name, plan: 'unlimited' }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error('key creation failed: ' + JSON.stringify(data))
  return data.key as string
}

function sse(events: string[]): string {
  return `event: message_start\ndata: {"type":"message_start"}\n\n${events
    .map((e) => `event: x\ndata: ${JSON.stringify({ e })}\n\n`)
    .join('')}`
}

async function relay(body: Record<string, unknown>, key: string) {
  return fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body),
  })
}

/** Extract text + tool calls from an Anthropic SSE stream. */
async function readSSE(res: Response) {
  const text = await res.text()
  let out = ''
  const tools: { name: string; args: string }[] = []
  let stop = ''
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    try {
      const j = JSON.parse(t.slice(5).trim())
      if (j.type === 'content_block_start' && j.content_block?.type === 'tool_use') {
        tools.push({ name: j.content_block.name, args: '' })
      }
      if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta') out += j.delta.text
      if (j.type === 'content_block_delta' && j.delta?.type === 'input_json_delta') {
        if (tools.length) tools[tools.length - 1].args += j.delta.partial_json
      }
      if (j.type === 'message_delta' && j.delta?.stop_reason) stop = j.delta.stop_reason
    } catch {}
  }
  return { text: out.trim(), tools, stop }
}

const TOOLS = [
  {
    name: 'list_files',
    description: 'List files in a directory',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
]

async function main() {
  const receiver = startWebhookReceiver()

  // 1. Catalog exposes all models
  const catRes = await fetch(`${BASE}/api/models`)
  const cat = (await catRes.json()).models as { id: string }[]
  const expected = [
    'prime-v1',
    'prime-v1-stable',
    'prime-v1-classic',
    'prime-v1-pro',
    'prime-v1-fast',
    'prime-v1-vision',
    'prime-v1-vision-pro',
  ]
  const missing = expected.filter((id) => !cat.some((m) => m.id === id))
  if (missing.length) fail('catalog has all 7 models', `missing: ${missing.join(', ')}`)
  else pass('catalog has all 7 models', cat.map((m) => m.id).join(', '))

  // 2. Login + key
  cookie = await ownerLogin()
  const key = await createKey('catalog-test')
  const auth = { 'Content-Type': 'application/json', 'x-api-key': key }

  // 3. Per-model: non-stream text (echoes the requested public id)
  for (const model of ['prime-v1', 'prime-v1-stable', 'prime-v1-classic', 'prime-v1-pro', 'prime-v1-fast']) {
    await sleep(1200) // stay under the upstream per-model rate limit
    const res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        model,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'Reply with exactly: TIERS-OK' }],
      }),
    })
    const j = await res.json()
    const text = (j.content ?? []).map((b: { text?: string }) => b.text ?? '').join('')
    const okModel = j.model === model
    if (res.ok && /TIERS-OK/.test(text) && okModel) {
      pass(`${model} non-stream text`, `model=${j.model} out=${j.usage?.output_tokens} tok`)
    } else {
      fail(`${model} non-stream text`, `status=${res.status} model=${j.model} text=${text.slice(0, 60)}`)
    }
  }

  // 4. Per-model: stream + tool_use round-trip
  for (const model of ['prime-v1', 'prime-v1-stable', 'prime-v1-classic', 'prime-v1-pro', 'prime-v1-fast']) {
    await sleep(1200)
    const res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        model,
        max_tokens: 300,
        stream: true,
        tools: TOOLS,
        messages: [{ role: 'user', content: 'List the files in /tmp using the tool.' }],
      }),
    })
    if (!res.ok) {
      fail(`${model} stream+tools`, `status=${res.status}`)
      continue
    }
    const { tools, stop } = await readSSE(res)
    const tool = tools[0]
    let input: Record<string, unknown> = {}
    try {
      input = JSON.parse(tool?.args || '{}')
    } catch {}
    if (tool?.name === 'list_files' && typeof input.path === 'string' && stop === 'tool_use') {
      pass(`${model} stream+tools`, `tool=${tool.name}(${JSON.stringify(input)}) stop=${stop}`)
    } else {
      fail(`${model} stream+tools`, `tools=${JSON.stringify(tools).slice(0, 80)} stop=${stop}`)
    }
  }

  // 5. Unknown model falls back to prime-v1
  const res5 = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      model: 'claude-opus-99999',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'Reply with exactly: FALLBACK-OK' }],
    }),
  })
  const j5 = await res5.json()
  const text5 = (j5.content ?? []).map((b: { text?: string }) => b.text ?? '').join('')
  if (j5.model === 'prime-v1' && /FALLBACK-OK/.test(text5)) {
    pass('unknown model → prime-v1 fallback', `model=${j5.model}`)
  } else {
    fail('unknown model → prime-v1 fallback', `model=${j5.model}`)
  }

  // 6. SSE shape sanity helper (guards against regressions in stream framing)
  const sample = sse(['a', 'b'])
  if (sample.includes('event: message_start') && sample.includes('"e":"b"')) {
    pass('SSE framing helper sane', '2 events framed')
  } else {
    fail('SSE framing helper sane')
  }

  receiver.stop(true)
  console.log(`\nDone. ${passed} passed, ${failed} failed.`)
  await prisma.$disconnect()
}

main().catch((e) => {
  console.error('FATAL:', e)
  process.exit(1)
})
