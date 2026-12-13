/**
 * Spaced probe: is the qwen-4.8 / glm-4-plus path genuinely healthier than
 * the saturated glm-5.x tiers, or just first-in-window luck?
 * 6s gap between calls to dodge the burst limiter.
 */
import ZAI from 'z-ai-web-dev-sdk'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const RUNS: Array<{ label: string; model: string }> = [
  { label: 'qwen-4.8  #1', model: 'qwen-4.8' },
  { label: 'qwen-4.8  #2', model: 'qwen-4.8' },
  { label: 'glm-4-plus #1', model: 'glm-4-plus' },
  { label: 'glm-4-plus #2', model: 'glm-4-plus' },
  { label: 'glm-5.3   #1', model: 'glm-5.3' },
  { label: 'qwen-4.8  #3', model: 'qwen-4.8' },
]

async function main() {
  const zai = await ZAI.create()
  for (let i = 0; i < RUNS.length; i++) {
    const { label, model } = RUNS[i]
    if (i > 0) await sleep(6000)
    try {
      const res = await zai.chat.completions.create({
        model,
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        max_tokens: 16,
        thinking: { type: 'disabled' },
      })
      const text = res?.choices?.[0]?.message?.content ?? ''
      console.log(`OK  ${label}  -> "${String(text).trim().slice(0, 20)}" model=${res?.model ?? '?'}`)
    } catch (e) {
      console.log(`ERR ${label}  -> ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 90)}`)
    }
  }
}

main().catch((e) => {
  console.error('probe failed:', e)
  process.exit(1)
})
