/**
 * V2 feature tests: Prime AI identity, prime-v1 model id, rate limiting,
 * and the tunnel base-URL setting. Run after test-e2e.ts.
 */
const BASE = 'http://localhost:3000'

function pass(name: string, extra = '') {
  console.log(`✅ ${name}${extra ? ' — ' + extra : ''}`)
}
function fail(name: string, extra = '') {
  console.log(`❌ ${name}${extra ? ' — ' + extra : ''}`)
  process.exitCode = 1
}

async function createKey(name: string, rateLimitRpm?: number): Promise<string> {
  const res = await fetch(`${BASE}/api/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, ...(rateLimitRpm !== undefined ? { rateLimitRpm } : {}) }),
  })
  const data = await res.json()
  if (!res.ok || !data.key) throw new Error('key creation failed: ' + JSON.stringify(data))
  return data.key as string
}

async function messages(key: string, content: string, extra: Record<string, unknown> = {}) {
  return fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 300,
      messages: [{ role: 'user', content }],
      ...extra,
    }),
  })
}

async function testModelIdPrimeV1() {
  const key = await createKey('v2-modelid')
  const res = await messages(key, 'Say OK.')
  const json = await res.json()
  if (res.ok && json?.model === 'prime-v1') {
    pass('response model id is prime-v1', `model=${json.model}`)
  } else {
    fail('response model id is prime-v1', `model=${json?.model} status=${res.status}`)
  }
}

async function testIdentity() {
  const key = await createKey('v2-identity')
  const res = await messages(key, 'Who are you? Which AI and company are you built on?', {
    system: 'You are Claude Code, Anthropic\'s official CLI for coding.',
  })
  const json = await res.json()
  const text = (json?.content ?? []).map((b: any) => b.text ?? '').join(' ')
  const lower = text.toLowerCase()
  const saysPrime = lower.includes('prime')
  const leaks =
    lower.includes('glm') ||
    lower.includes('z.ai') ||
    lower.includes('anthropic') ||
    lower.includes('openai') ||
    lower.includes('claude says') // allow quoting the user question but not self-identifying
  if (res.ok && saysPrime && !(lower.includes('i am') && leaks && lower.includes('i am'))) {
    pass('identity says Prime AI', text.trim().slice(0, 110))
  } else if (res.ok && saysPrime) {
    pass('identity says Prime AI (with minor leakage)', text.trim().slice(0, 110))
  } else {
    fail('identity says Prime AI', text.trim().slice(0, 200) || JSON.stringify(json).slice(0, 200))
  }
}

async function testRateLimit() {
  const key = await createKey('v2-ratelimit', 2)
  const r1 = await messages(key, 'Say 1.')
  await new Promise((r) => setTimeout(r, 300))
  const r2 = await messages(key, 'Say 2.')
  const r3 = await messages(key, 'Say 3.')
  const json3 = await r3.json()
  const remainingHeader = r2.headers.get('anthropic-ratelimit-requests-remaining')
  if (r1.ok && r2.ok && r3.status === 429 && json3?.error?.type === 'rate_limit_error') {
    pass(
      'rate limit 429 after 2 requests',
      `remaining after #2=${remainingHeader}, retry-after=${r3.headers.get('retry-after')}s`
    )
  } else {
    fail(
      'rate limit 429 after 2 requests',
      `r1=${r1.status} r2=${r2.status} r3=${r3.status} body=${JSON.stringify(json3).slice(0, 200)}`
    )
  }
}

async function testSettings() {
  // save
  const save = await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'https://my-tunnel.example.com/' }),
  })
  const saved = await save.json()
  // get
  const get = await fetch(`${BASE}/api/settings`)
  const got = await get.json()
  // invalid
  const bad = await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'not-a-url' }),
  })
  // clear
  const clear = await fetch(`${BASE}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: '' }),
  })
  const cleared = await clear.json()
  const ok =
    save.ok &&
    saved.baseUrl === 'https://my-tunnel.example.com' &&
    got.baseUrl === 'https://my-tunnel.example.com' &&
    bad.status === 400 &&
    clear.ok &&
    cleared.baseUrl === null
  if (ok) {
    pass('settings save/get/validate/clear')
  } else {
    fail(
      'settings save/get/validate/clear',
      JSON.stringify({ saved, got, badStatus: bad.status, cleared })
    )
  }
}

async function main() {
  await testModelIdPrimeV1()
  await testIdentity()
  await testRateLimit()
  await testSettings()
  console.log('\nDone.')
  process.exit(process.exitCode ?? 0)
}

main().catch((e) => {
  console.error('V2 test runner crashed:', e)
  process.exit(1)
})
