/**
 * Pool-separation experiment:
 * 1. wait for the burst window to reset
 * 2. qwen-4.8 -> hope OK
 * 3. immediately glm-5.3 in the same window -> ERR would prove separate pools
 * 4. control: glm-4.5-air after another gap
 */
import ZAI from 'z-ai-web-dev-sdk'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function tryModel(zai: any, model: string) {
  try {
    const res = await zai.chat.completions.create({
      model,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      max_tokens: 16,
      thinking: { type: 'disabled' },
    })
    const text = res?.choices?.[0]?.message?.content ?? ''
    return `OK  -> "${String(text).trim().slice(0, 20)}" model=${res?.model ?? '?'}`
  } catch (e) {
    return `ERR -> ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 80)}`
  }
}

async function main() {
  const zai = await ZAI.create()
  console.log('waiting 60s for burst window to reset...', flush())
  await sleep(60000)
  console.log('qwen-4.8    :', await tryModel(zai, 'qwen-4.8'), flush())
  await sleep(3000)
  console.log('glm-5.3     :', await tryModel(zai, 'glm-5.3'), flush())
  await sleep(3000)
  console.log('glm-4.5-air :', await tryModel(zai, 'glm-4.5-air'), flush())
}

function flush() {
  return ''
}

main().catch((e) => {
  console.error('probe failed:', e)
  process.exit(1)
})
