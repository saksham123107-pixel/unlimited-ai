/**
 * Live upstream health probe: tests each pool directly through the SDK.
 * Reports status + latency per backend so we know exactly which pool is sick.
 */
import ZAI from 'z-ai-web-dev-sdk'

const targets = ['glm-5.3', 'glm-4.5-air', 'qwen-4.8'] as const

async function probe(zai: InstanceType<typeof ZAI>, model: string): Promise<void> {
  const t0 = Date.now()
  try {
    const res = await zai.chat.completions.create({
      model,
      messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
      max_tokens: 8,
    })
    const ms = Date.now() - t0
    const text = (res as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content ?? ''
    console.log(`OK      ${model.padEnd(12)} ${String(ms).padStart(6)}ms  reply=${JSON.stringify(text.slice(0, 40))}`)
  } catch (e) {
    const ms = Date.now() - t0
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
    console.log(`FAIL    ${model.padEnd(12)} ${String(ms).padStart(6)}ms  ${msg.slice(0, 220)}`)
  }
}

async function main() {
  const zai = await ZAI.create()
  for (const m of targets) await probe(zai, m)
}
main().catch((e) => {
  console.error('probe crashed:', e)
  process.exit(1)
})
