/** Dump the RAW DeepSeek web SSE lines to see the exact wire protocol. */
import { resolveDeepseekToken, webSession, webPow } from '../src/lib/relay/deepseek'

async function main() {
  const resolved = await resolveDeepseekToken()
  if (!resolved) process.exit(1)
  const token = resolved.token
  const sessionId = await webSession(token)
  const pow = await webPow(token, '/api/v0/chat/completion')
  const res = await fetch('https://chat.deepseek.com/api/v0/chat/completion', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://chat.deepseek.com',
      referer: `https://chat.deepseek.com/a/chat/s/${sessionId}`,
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      'x-client-version': '2.4.2',
      'x-client-platform': 'web',
      'x-ds-pow-response': pow,
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
    },
    body: JSON.stringify({
      chat_session_id: sessionId,
      parent_message_id: null,
      prompt:
        '<｜begin▁of▁sentence｜><｜User｜>Count from one to five in words, comma-separated, nothing else. Then say the word PINEAPPLE.<｜Assistant｜>',
      ref_file_ids: [],
      thinking_enabled: false,
      search_enabled: false,
      model_type: 'default',
    }),
  })
  console.log('status', res.status)
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let lines = 0
  const MAX = 40
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const parts = buf.split('\n')
    buf = parts.pop() ?? ''
    for (const line of parts) {
      lines++
      if (lines <= MAX) console.log(`L${String(lines).padStart(2, '0')} | ${line.slice(0, 160)}`)
    }
  }
  if (buf.trim()) {
    lines++
    console.log(`L${String(lines).padStart(2, '0')} | ${buf.slice(0, 160)}`)
  }
  console.log('total lines:', lines)
}

main().catch((e) => {
  console.error('crashed:', e)
  process.exit(1)
})
