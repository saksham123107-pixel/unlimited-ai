/** Debug the DeepSeek web protocol: token check + session creation, raw shapes. */
import { resolveDeepseekToken } from '../src/lib/relay/deepseek'

const WEB_HEADERS_DEBUG_EXPORT = {
  'content-type': 'application/json',
  origin: 'https://chat.deepseek.com',
  referer: 'https://chat.deepseek.com/',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  'x-client-version': '2.4.2',
  'x-client-platform': 'web',
  accept: '*/*',
  'accept-language': 'en-US,en;q=0.9',
}

async function main() {
  const resolved = await resolveDeepseekToken()
  if (!resolved) {
    console.log('❌ no token')
    process.exit(1)
  }
  const base = 'https://chat.deepseek.com'
  const headers = { ...WEB_HEADERS_DEBUG_EXPORT, authorization: `Bearer ${resolved.token}` }

  // 1) whoami
  const t0 = Date.now()
  const me = await fetch(`${base}/api/v0/users/current`, { headers, signal: AbortSignal.timeout(15_000) })
  const meBody = await me.text().catch(() => '')
  console.log(`users/current → ${me.status} (${Date.now() - t0}ms) ${meBody.slice(0, 300)}`)

  // 2) session create
  const t1 = Date.now()
  const sess = await fetch(`${base}/api/v0/chat_session/create`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(15_000),
  })
  const sessBody = await sess.text().catch(() => '')
  console.log(`chat_session/create → ${sess.status} (${Date.now() - t1}ms) ${sessBody.slice(0, 500)}`)

  // 3) pow challenge
  const t2 = Date.now()
  const pow = await fetch(`${base}/api/v0/chat/create_pow_challenge`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ target_path: '/api/v0/chat/completion' }),
    signal: AbortSignal.timeout(15_000),
  })
  const powBody = await pow.text().catch(() => '')
  console.log(`create_pow_challenge → ${pow.status} (${Date.now() - t2}ms) ${powBody.slice(0, 500)}`)
}

main().catch((e) => {
  console.error('debug crashed:', e)
  process.exit(1)
})
