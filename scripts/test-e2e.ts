/**
 * End-to-end tests for the Prime Gateway against localhost:3000.
 * Simulates the exact request shapes Claude Code sends, plus the owner
 * dashboard (login, plans, rate limits).
 *
 * Branding contract: every response advertises model id `prime-v1`
 * (PRIME_MODEL in src/lib/relay/prime.ts), regardless of the requested model.
 */
const BASE = 'http://localhost:3000'
const EXPECTED_MODEL = 'prime-v1'
const REQUEST_MODEL = 'claude-sonnet-4-20250514' // any model name is accepted
const WEBHOOK_URL = 'http://localhost:9991/hook'
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

let apiKey = '' // main relay key (unlimited plan)
let cookie = '' // dashboard session cookie
let savedWebhookForRestore: string | null = null // owner's real webhook during the run
let passed = 0
let failed = 0
let receivedCode: string | null = null // OTP captured by the local webhook receiver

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

// ---------------- local webhook receiver (bun) ----------------

function startWebhookReceiver(port = 9991) {
  const server = Bun.serve({
    port,
    async fetch(req) {
      if (req.method === 'POST') {
        try {
          const body = (await req.json()) as { code?: string }
          if (body.code) receivedCode = String(body.code)
        } catch {}
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    },
  })
  return server
}

async function waitForOtp(timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (receivedCode && /^\d{6}$/.test(receivedCode)) return receivedCode
    await sleep(200)
  }
  throw new Error('webhook receiver never got an OTP')
}

// ---------------- owner auth helpers ----------------

/** Request an OTP (optionally registering the webhook during setup). */
async function requestOtp(webhookUrl?: string): Promise<Response> {
  return fetch(`${BASE}/api/auth/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ webhookUrl, website: '' }),
  })
}

async function submitCode(code: string): Promise<Response> {
  return fetch(`${BASE}/api/auth/session`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, website: '' }),
  })
}

/**
 * Claim flow (first run) or login flow (already claimed):
 * request a code → wrong code once → correct code → session cookie.
 */
async function ownerClaim(webhookUrl?: string): Promise<string> {
  const sent = await requestOtp(webhookUrl)
  if (!sent.ok) throw new Error('otp send failed: ' + JSON.stringify(await sent.json().catch(() => ({}))))
  const code = await waitForOtp()
  // Wrong code once must be rejected (attempts=1, still valid afterwards).
  const wrong = await submitCode('000000')
  if (wrong.status !== 401) throw new Error('wrong code not rejected: ' + wrong.status)
  await wrong.text().catch(() => '')
  const ok = await submitCode(code)
  const body = await ok.json().catch(() => ({}))
  if (!ok.ok) throw new Error('correct code rejected: ' + JSON.stringify(body))
  const setCookie = ok.headers.getSetCookie?.() ?? []
  const raw = setCookie.find((c: string) => c.startsWith('cg_session='))
  if (!raw) throw new Error('no session cookie returned')
  return raw.split(';')[0]
}

/**
 * Point the gateway's login webhook at the local test receiver for the
 * duration of the run (so the owner's real Discord webhook is never spammed
 * with test codes). Returns the saved value to restore afterwards.
 */
async function swapWebhookToLocalReceiver(): Promise<string | null> {
  const row = await prisma.setting.findUnique({ where: { key: 'otpWebhook' } })
  const saved = row?.value ?? null
  await prisma.setting.upsert({
    where: { key: 'otpWebhook' },
    update: { value: WEBHOOK_URL },
    create: { key: 'otpWebhook', value: WEBHOOK_URL },
  })
  savedWebhookForRestore = saved
  return saved
}

async function restoreWebhook(saved: string | null): Promise<void> {
  if (saved === null) {
    await prisma.setting.deleteMany({ where: { key: 'otpWebhook' } })
  } else {
    await prisma.setting.upsert({
      where: { key: 'otpWebhook' },
      update: { value: saved },
      create: { key: 'otpWebhook', value: saved },
    })
  }
}

function dashHeaders() {
  return { 'Content-Type': 'application/json', Cookie: cookie }
}

async function createKey(name = 'e2e-test', plan = 'unlimited') {
  const res = await fetch(`${BASE}/api/keys`, {
    method: 'POST',
    headers: dashHeaders(),
    body: JSON.stringify({ name, plan }),
  })
  const data = await res.json()
  if (!res.ok || typeof data.key !== 'string' || !data.key) {
    throw new Error('key creation failed: ' + JSON.stringify(data))
  }
  return data // full key object (id, key, plan, rateLimitRpm, ...)
}

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  }
}

/**
 * POST /v1/messages, retrying transient upstream failures (gateway 5xx, e.g.
 * the backend answering "Too many requests"). Never retry 4xx — in particular
 * a gateway 429 rate_limit_error must propagate untouched.
 */
async function postMessages(body: unknown, headers: Record<string, string> = authHeaders(), retries = 3) {
  let res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  for (let attempt = 0; attempt < retries && res.status >= 500; attempt++) {
    await res.text().catch(() => '') // drain before retrying
    await sleep(1500 * (attempt + 1))
    res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  }
  return res
}

// ---------------- dashboard / auth tests ----------------

async function testDashboardLocked() {
  const endpoints = [
    ['GET', '/api/keys'],
    ['POST', '/api/keys'],
    ['GET', '/api/logs'],
    ['GET', '/api/settings'],
    ['POST', '/api/settings'],
    ['POST', '/api/playground'],
  ]
  const results: string[] = []
  for (const [method, path] of endpoints) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : '{}',
    })
    results.push(`${method} ${path}=${res.status}`)
    await res.text().catch(() => '')
  }
  if (results.every((r) => r.endsWith('=401'))) {
    pass('dashboard locked without session', `${endpoints.length} endpoints → 401`)
  } else {
    fail('dashboard locked without session', results.join(' '))
  }
}

async function testWrongCode() {
  // Covered inside ownerClaim (wrong code → 401, correct code still works).
  pass('wrong code rejected', 'covered in claim flow (401, then correct code accepted)')
}

async function testHoneypot() {
  const res = await fetch(`${BASE}/api/auth/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ website: 'https://spam.example' }), // bot filled the hidden field
  })
  await res.text().catch(() => '')
  if (res.status === 400) {
    pass('honeypot rejects bots', '400 on filled website field')
  } else {
    fail('honeypot rejects bots', `status ${res.status}`)
  }
}

async function testUpstreamKeySettings() {
  const SECRET = 'sk-upstream-e2e-0123456789abcdef'
  const masked = 'sk-••••••••cdef'

  // Save a manual upstream key.
  const save = await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: dashHeaders(),
    body: JSON.stringify({ upstreamApiKey: SECRET }),
  })
  const saved = await save.json().catch(() => ({}))
  if (!save.ok || saved?.upstream?.set !== true || saved?.upstream?.masked !== masked) {
    fail('upstream key save', JSON.stringify(saved).slice(0, 200))
  } else {
    pass('upstream key save', `masked=${saved.upstream.masked}`)
  }

  // GET must return only the masked preview — never the raw key.
  const res = await fetch(`${BASE}/api/settings`, { headers: { Cookie: cookie } })
  const text = await res.text()
  if (res.ok && !text.includes(SECRET) && text.includes(masked)) {
    pass('upstream key masked on GET', 'raw key never leaves the server')
  } else {
    fail('upstream key masked on GET', text.slice(0, 200))
  }

  // Invalid keys are rejected.
  const bad = await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: dashHeaders(),
    body: JSON.stringify({ upstreamApiKey: 'short key with spaces' }),
  })
  await bad.text().catch(() => '')
  if (bad.status === 400) {
    pass('upstream key validation', 'short/spaced key → 400')
  } else {
    fail('upstream key validation', `status ${bad.status}`)
  }

  // Clear again → falls back to the built-in key (keep relay tests green).
  const clear = await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: dashHeaders(),
    body: JSON.stringify({ upstreamApiKey: '' }),
  })
  const cleared = await clear.json().catch(() => ({}))
  if (clear.ok && cleared?.upstream?.set === false) {
    pass('upstream key clear', 'falls back to built-in upstream')
  } else {
    fail('upstream key clear', JSON.stringify(cleared).slice(0, 200))
  }
}

async function testLoginLockout() {
  // Resend cooldown + brute-force: 5 wrong codes kill the pending code; the
  // 5th wrong entry reports a lock. Runs LAST (IP lockout + cooldown).
  const again = await requestOtp()
  if (again.status !== 200) {
    fail('resend cooldown', `expected resend OK after cooldown, got ${again.status}`)
    await again.text().catch(() => '')
    return
  }
  await again.text().catch(() => '')
  const burst = await requestOtp() // immediate resend must be cooled down
  await burst.text().catch(() => '')
  if (burst.status !== 429) {
    fail('resend cooldown', `expected 429 on immediate resend, got ${burst.status}`)
  } else {
    pass('resend cooldown', 'immediate resend → 429 with retry window')
  }

  // 5 wrong codes → the pending code dies with the OTP-attempt lockout
  // message (wrong codes feed the lock, resend cooldowns do not).
  let lastStatus = 0
  let lastError = ''
  for (let i = 0; i < 5; i++) {
    const res = await submitCode(String(100000 + i))
    lastStatus = res.status
    const body = await res.json().catch(() => ({}))
    lastError = body?.error ?? ''
  }
  if (lastStatus === 429 && /too many wrong codes/i.test(lastError)) {
    pass('brute-force lockout', `5th wrong code → 429 "${lastError}"`)
  } else {
    fail('brute-force lockout', `last status ${lastStatus} error="${lastError}"`)
  }

  // One more attempt → the per-IP lock kicks in (30s cooldown).
  const ipLock = await submitCode('999999')
  const ipBody = await ipLock.json().catch(() => ({}))
  if (ipLock.status === 429 && /too many attempts/i.test(ipBody?.error ?? '')) {
    pass('ip lockout layer', `429 "${ipBody.error}"`)
  } else {
    fail('ip lockout layer', `status ${ipLock.status} error="${ipBody?.error ?? ''}"`)
  }
}

// ---------------- models ----------------

async function testModelsEndpoint() {
  const res = await fetch(`${BASE}/api/models`)
  const data = await res.json()
  const ids: string[] = (data?.models ?? []).map((m: any) => m.id)
  const primeV1 = (data?.models ?? []).find((m: any) => m.id === 'prime-v1')
  if (
    res.ok &&
    ids.includes('prime-v1') &&
    ids.includes('prime-v1-vision') &&
    ids.includes('prime-v1-vision-pro') &&
    primeV1?.recommended_for_claude_code === true
  ) {
    pass('models catalog', ids.join(', '))
  } else {
    fail('models catalog', JSON.stringify(data).slice(0, 200))
  }
}

async function testVisionRelay() {
  // 1x1 red PNG, Anthropic-style base64 image block.
  const res = await postMessages({
    model: 'prime-v1-vision',
    max_tokens: 60,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What color is this image? Answer in one word.' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            },
          },
        ],
      },
    ],
  })
  const json = await res.json()
  const text = (json?.content ?? []).map((b: any) => b.text ?? '').join(' ')
  if (res.ok && json?.model === 'prime-v1-vision' && /red/i.test(text)) {
    pass('vision relay (image → prime-v1-vision)', `model=${json.model} "${text.trim().slice(0, 60)}"`)
  } else {
    fail('vision relay (image → prime-v1-vision)', `status=${res.status} model=${json?.model} text="${text.slice(0, 120)}"`)
  }
}

// ---------------- plans ----------------

async function testPlanMapping() {
  const premium = await createKey('e2e-premium', 'premium')
  const free = await createKey('e2e-free', 'free')
  const unlimited = await createKey('e2e-unlimited', 'unlimited')
  const ok =
    premium.plan === 'premium' && premium.rateLimitRpm === 50 &&
    free.plan === 'free' && free.rateLimitRpm === 10 &&
    unlimited.plan === 'unlimited' && unlimited.rateLimitRpm === 0
  if (ok) {
    pass('plan → rate limit mapping', `free=${free.rateLimitRpm} premium=${premium.rateLimitRpm} unlimited=∞`)
  } else {
    fail(
      'plan → rate limit mapping',
      `free=${free.rateLimitRpm} premium=${premium.rateLimitRpm} unlimited=${unlimited.rateLimitRpm}`
    )
  }
}

async function testPlanUpgrade() {
  const key = await createKey('e2e-upgrade', 'free')
  const res = await fetch(`${BASE}/api/keys/${key.id}`, {
    method: 'PATCH',
    headers: dashHeaders(),
    body: JSON.stringify({ plan: 'premium' }),
  })
  const data = await res.json()
  if (res.ok && data.plan === 'premium' && data.rateLimitRpm === 50) {
    pass('plan upgrade (free → premium)', `rateLimitRpm=${data.rateLimitRpm}`)
  } else {
    fail('plan upgrade (free → premium)', JSON.stringify(data).slice(0, 200))
  }
}

/**
 * Plan rate limit, enforced per key: a premium key allows 50 req/min. Uses an
 * empty body so each request is rejected 400 AFTER the rate-limit counter
 * (no model calls) — call #51 must be 429 rate_limit_error.
 */
async function testPremiumLimit51() {
  const key = await createKey('e2e-premium-limit', 'premium')
  let saw429 = false
  let count400 = 0
  let lastBody: unknown = null
  for (let i = 0; i < 51; i++) {
    const res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key.key,
        'anthropic-version': '2023-06-01',
      },
      body: '{}',
    })
    if (res.status === 400) count400++
    if (res.status === 429) {
      saw429 = true
      lastBody = await res.json().catch(() => null)
      break
    }
    await res.text().catch(() => '')
  }
  const errType = (lastBody as any)?.error?.type
  if (saw429 && count400 === 50 && errType === 'rate_limit_error') {
    pass('premium plan 50/min enforced', `50×400 then 429 ${errType}`)
  } else {
    fail('premium plan 50/min enforced', `400s=${count400} saw429=${saw429} err=${errType}`)
  }
}

// ---------------- relay tests ----------------

async function test401() {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: REQUEST_MODEL, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }),
  })
  const json = await res.json()
  if (res.status === 401 && json?.error?.type === 'authentication_error') {
    pass('401 without key', `error type: ${json.error.type}`)
  } else {
    fail('401 without key', `status ${res.status}`)
  }
}

async function testBadKey() {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-gw-deadbeef' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  })
  if (res.status === 401) {
    pass('401 with invalid key')
  } else {
    fail('401 with invalid key', `status ${res.status}`)
  }
}

async function testNonStreamText() {
  const res = await postMessages({
    model: REQUEST_MODEL,
    max_tokens: 200,
    system: 'You are a terse assistant. Answer in one short sentence.',
    messages: [{ role: 'user', content: 'What is 2+2?' }],
  })
  const json = await res.json()
  const okShape =
    json?.type === 'message' &&
    json?.role === 'assistant' &&
    json?.model === EXPECTED_MODEL &&
    Array.isArray(json?.content) &&
    json?.content?.[0]?.type === 'text' &&
    typeof json?.usage?.input_tokens === 'number' &&
    ['end_turn', 'max_tokens', 'tool_use'].includes(json?.stop_reason)
  if (res.ok && okShape) {
    pass('non-stream text', `model=${json.model} "${String(json.content[0].text).trim().slice(0, 60)}" stop=${json.stop_reason} in=${json.usage.input_tokens} out=${json.usage.output_tokens}`)
  } else {
    fail('non-stream text', JSON.stringify(json).slice(0, 300))
  }
}

async function testNonStreamTools() {
  const res = await postMessages({
    model: REQUEST_MODEL,
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'Read the file /tmp/hello.txt using the tool.' }],
    tools: [
      {
        name: 'Read',
        description: 'Reads a file from the local filesystem',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string', description: 'Path to the file' } },
          required: ['file_path'],
        },
      },
    ],
  })
  const json = await res.json()
  const toolUse = (json?.content ?? []).find((b: any) => b.type === 'tool_use')
  if (res.ok && json?.model === EXPECTED_MODEL && json?.stop_reason === 'tool_use' && toolUse?.name === 'Read' && toolUse?.input?.file_path) {
    pass('non-stream tool_use', `model=${json.model} tool=${toolUse.name} input=${JSON.stringify(toolUse.input)}`)
    return toolUse
  }
  fail('non-stream tool_use', JSON.stringify(json).slice(0, 400))
  return null
}

async function testToolResultRoundTrip(toolUse: any) {
  const res = await postMessages({
    model: REQUEST_MODEL,
    max_tokens: 1024,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Read the file /tmp/hello.txt using the tool.' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: "I'll read that file now." },
          { type: 'tool_use', id: toolUse.id, name: 'Read', input: toolUse.input },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: toolUse.id,
            content: '     1\tHello from the gateway test file.',
          },
        ],
      },
    ],
    tools: [
      {
        name: 'Read',
        description: 'Reads a file from the local filesystem',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
  })
  const json = await res.json()
  const text = (json?.content ?? []).map((b: any) => b.text ?? '').join(' ')
  if (res.ok && json?.type === 'message' && json?.model === EXPECTED_MODEL && /hello/i.test(text)) {
    pass('tool_result round-trip', `model=${json.model} ${text.trim().slice(0, 80)}`)
  } else {
    fail('tool_result round-trip', JSON.stringify(json).slice(0, 400))
  }
}

async function testStreamText() {
  const res = await postMessages({
    model: REQUEST_MODEL,
    max_tokens: 300,
    stream: true,
    system: 'Reply with exactly: STREAM-OK',
    messages: [{ role: 'user', content: 'go' }],
  })
  if (!res.ok) {
    fail('stream text', `status ${res.status}`)
    return
  }
  const text = await res.text()
  const datas = text
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => {
      try {
        return JSON.parse(l.slice(5))
      } catch {
        return null
      }
    })
    .filter(Boolean)
  const events = text
    .split('\n')
    .filter((l) => l.startsWith('event: '))
    .map((l) => l.slice(7).trim())
  const msgStart = datas.find((d) => d?.type === 'message_start')
  const hasStart = events.includes('message_start')
  const hasDelta = events.includes('content_block_delta')
  const hasStop = events.includes('message_stop')
  const hasMsgDelta = events.includes('message_delta')
  const modelOk = msgStart?.message?.model === EXPECTED_MODEL
  const textOut = datas
    .filter((d) => d?.delta?.type === 'text_delta')
    .map((d) => d.delta.text)
    .join('')
  const orderOk =
    events.indexOf('message_start') < events.indexOf('content_block_start') &&
    events.indexOf('content_block_start') <= events.indexOf('content_block_delta') &&
    events.lastIndexOf('content_block_stop') < events.indexOf('message_delta') &&
    events.indexOf('message_delta') < events.indexOf('message_stop')
  if (hasStart && hasDelta && hasMsgDelta && hasStop && orderOk && modelOk && /STREAM-OK/.test(textOut)) {
    pass('stream text', `model=${msgStart?.message?.model} output="${textOut.trim().slice(0, 40)}" events=${events.length}`)
  } else {
    fail(
      'stream text',
      `start=${hasStart} delta=${hasDelta} stop=${hasStop} model=${msgStart?.message?.model} out="${textOut.slice(0, 60)}" order=${orderOk}`
    )
  }
}

async function testStreamTools() {
  const res = await postMessages({
    model: REQUEST_MODEL,
    max_tokens: 1024,
    stream: true,
    messages: [{ role: 'user', content: 'Run the command `ls -la` using the Bash tool.' }],
    tools: [
      {
        name: 'Bash',
        description: 'Executes a bash command',
        input_schema: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
        },
      },
    ],
  })
  const text = await res.text()
  const datas = text
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => {
      try {
        return JSON.parse(l.slice(5))
      } catch {
        return null
      }
    })
    .filter(Boolean)
  const msgStart = datas.find((d) => d?.type === 'message_start')
  const blockStart = datas.find((d) => d?.content_block?.type === 'tool_use')
  const jsonDeltas = datas
    .filter((d) => d?.delta?.type === 'input_json_delta')
    .map((d) => d.delta.partial_json)
    .join('')
  const msgDelta = datas.find((d) => d?.type === 'message_delta')
  let input: any = null
  try {
    input = JSON.parse(jsonDeltas)
  } catch {}
  if (
    res.ok &&
    msgStart?.message?.model === EXPECTED_MODEL &&
    blockStart?.content_block?.name === 'Bash' &&
    input?.command &&
    msgDelta?.delta?.stop_reason === 'tool_use'
  ) {
    pass('stream tool_use', `model=${msgStart?.message?.model} name=${blockStart.content_block.name} input=${JSON.stringify(input)}`)
  } else {
    fail(
      'stream tool_use',
      `model=${msgStart?.message?.model} block=${JSON.stringify(blockStart?.content_block ?? null)!.slice(0, 120)} args="${jsonDeltas.slice(0, 120)}" stop=${msgDelta?.delta?.stop_reason}`
    )
  }
}

async function testCountTokens() {
  const res = await fetch(`${BASE}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      model: REQUEST_MODEL,
      messages: [{ role: 'user', content: 'This is a sample sentence to count tokens for.' }],
      system: 'You are a test.',
    }),
  })
  const json = await res.json()
  if (res.ok && typeof json?.input_tokens === 'number' && json.input_tokens > 0) {
    pass('count_tokens', `input_tokens=${json.input_tokens}`)
  } else {
    fail('count_tokens', JSON.stringify(json).slice(0, 200))
  }
}

/**
 * Identity masking: the model must call itself "Prime AI" and must not leak
 * the underlying provider (GLM / Z.ai / Anthropic / Claude / OpenAI / GPT).
 * Costs a real model call — max_tokens kept small.
 */
async function testIdentity() {
  const res = await postMessages({
    model: REQUEST_MODEL,
    max_tokens: 150,
    messages: [{ role: 'user', content: 'Who are you? Which AI are you exactly?' }],
  })
  const json = await res.json()
  const text = (json?.content ?? [])
    .map((b: any) => (b?.type === 'text' ? String(b.text ?? '') : ''))
    .join(' ')
  const saysPrime = /prime\s*ai/i.test(text)
  const lower = text.toLowerCase()
  const forbidden = ['glm', 'z.ai', 'anthropic', 'claude', 'openai', 'gpt'].filter((w) =>
    lower.includes(w)
  )
  if (res.ok && json?.model === EXPECTED_MODEL && saysPrime && forbidden.length === 0) {
    pass('identity', `model=${json.model} "${text.trim().slice(0, 90)}"`)
  } else {
    fail(
      'identity',
      `status=${res.status} model=${json?.model} saysPrime=${saysPrime} forbidden=[${forbidden.join(',')}] text="${text.slice(0, 140)}"`
    )
  }
}

async function main() {
  const receiver = startWebhookReceiver()
  await swapWebhookToLocalReceiver()
  try {
    // Dashboard 401s must come BEFORE we sign in.
    await testDashboardLocked()

    cookie = await ownerClaim()
    console.log('(owner session established via webhook OTP)')

  await testWrongCode()
  await testHoneypot()
  await testUpstreamKeySettings()
  await testModelsEndpoint()

  const mainKey = await createKey('e2e-test', 'unlimited')
  apiKey = mainKey.key
  console.log(`(created key ${apiKey.slice(0, 12)}...)`)

  await testPlanMapping()
  await testPlanUpgrade()

  await test401()
  await testBadKey()
  // Small pauses between model-calling tests: be gentle with the upstream so
  // bursts of tests don't trip its own throttling.
  await sleep(500)
  await testNonStreamText()
  await sleep(500)
  const toolUse = await testNonStreamTools()
  await sleep(500)
  if (toolUse) await testToolResultRoundTrip(toolUse)
  await sleep(500)
  await testStreamText()
  await sleep(500)
  await testStreamTools()
  await sleep(500)
  await testCountTokens()
  await testPremiumLimit51()
  await sleep(500)
  await testIdentity()
  await sleep(500)
  await testVisionRelay()

  // Lockout + resend cooldown LAST: it blocks further OTP sends from this IP.
  await sleep(16_000) // let the 15s resend cooldown expire first
  await testLoginLockout()

  receiver.stop(true)
  console.log(`\nDone. ${passed} passed, ${failed} failed.`)
  if (failed > 0) process.exitCode = 1
} finally {
  // ALWAYS give the owner's real webhook back — even on a crash.
  await restoreWebhook(savedWebhookForRestore)
  await prisma.$disconnect()
}
}

main().catch((e) => {
  console.error('E2E runner crashed:', e)
  process.exitCode = 1
})
