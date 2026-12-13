/**
 * Probe whether the built-in upstream accepts non-GLM model ids (qwen etc.)
 * and which GLM tiers are currently alive vs 429.
 */
import ZAI from 'z-ai-web-dev-sdk'

const MODELS = [
  'qwen-4.8',
  'qwen4.8',
  'qwen-4',
  'qwen3-max',
  'qwen-max',
  'qwen-plus',
  'glm-5.3',
  'glm-5.2',
  'glm-5',
  'glm-4.6',
  'glm-4.5-air',
]

async function main() {
  const zai = await ZAI.create()
  for (const model of MODELS) {
    try {
      const res = await zai.chat.completions.create({
        model,
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        max_tokens: 16,
        thinking: { type: 'disabled' },
      })
      const text = res?.choices?.[0]?.message?.content ?? ''
      console.log(`OK  ${model.padEnd(12)} -> "${String(text).trim().slice(0, 30)}" model=${res?.model ?? '?'}`)
    } catch (e) {
      const msg = (e as Error).message.replace(/\s+/g, ' ').slice(0, 110)
      console.log(`ERR ${model.padEnd(12)} -> ${msg}`)
    }
  }
}

main().catch((e) => {
  console.error('probe failed:', e)
  process.exit(1)
})
