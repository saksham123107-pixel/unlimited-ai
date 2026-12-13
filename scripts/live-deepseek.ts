/**
 * Live probe of the DeepSeek web path with the token stored in the DB.
 *   bun run scripts/live-deepseek.ts
 * Tiny prompts only — never prints the token.
 */
import { deepseekCompletion, resolveDeepseekToken } from '../src/lib/relay/deepseek'
import type { AnthropicRequest } from '../src/lib/relay/translate'

async function main() {
  const resolved = await resolveDeepseekToken()
  if (!resolved) {
    console.log('❌ no token in DB')
    process.exit(1)
  }
  console.log(`token present: ${resolved.token.slice(0, 4)}…${resolved.token.slice(-4)} (mode=${resolved.mode})`)

  const body: AnthropicRequest = {
    model: 'deepseek-chat',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'Reply with exactly: DS-OK' }],
  }

  // ---- non-stream ----
  const t0 = Date.now()
  try {
    const res = (await deepseekCompletion({ body, modelId: 'deepseek-chat', thinking: false, stream: false })) as {
      choices?: Array<{ message?: { content?: string } }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    const text = res.choices?.[0]?.message?.content ?? ''
    console.log(`✅ non-stream (${Date.now() - t0}ms): "${text.trim().slice(0, 80)}" usage=${JSON.stringify(res.usage ?? {})}`)
  } catch (e) {
    console.log(`❌ non-stream (${Date.now() - t0}ms): ${(e as Error).message.slice(0, 220)}`)
    process.exit(1)
  }

  // ---- stream ----
  const t1 = Date.now()
  try {
    const stream = (await deepseekCompletion({ body, modelId: 'deepseek-chat', thinking: false, stream: true })) as ReadableStream<Uint8Array>
    const reader = stream.getReader()
    const dec = new TextDecoder()
    let sse = ''
    let firstDeltaMs = -1
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      sse += dec.decode(value, { stream: true })
      if (firstDeltaMs < 0 && sse.includes('"content"')) firstDeltaMs = Date.now() - t1
    }
    let text = ''
    let chunks = 0
    let hasDone = false
    for (const line of sse.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('data:')) continue
      const payload = t.slice(5).trim()
      if (payload === '[DONE]') {
        hasDone = true
        continue
      }
      try {
        const j = JSON.parse(payload)
        const d = j.choices?.[0]?.delta
        if (typeof d?.content === 'string' && d.content) {
          text += d.content
          chunks++
        }
      } catch {}
    }
    console.log(
      `✅ stream (${Date.now() - t1}ms, first delta ${firstDeltaMs}ms, ${chunks} chunks, [DONE]=${hasDone}): "${text.trim().slice(0, 80)}"`
    )
  } catch (e) {
    console.log(`❌ stream (${Date.now() - t1}ms): ${(e as Error).message.slice(0, 220)}`)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error('probe crashed:', e)
  process.exit(1)
})
