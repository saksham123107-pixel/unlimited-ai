/**
 * Probe which backend models the z-ai-web-dev-sdk accepts.
 * Tests standard chat with several model ids + vision chat with an image.
 */
import ZAI from 'z-ai-web-dev-sdk'

async function tryChat(zai: any, model: string | undefined) {
  const label = model ?? '(default)'
  try {
    const res = await zai.chat.completions.create({
      ...(model ? { model } : {}),
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      max_tokens: 512,
      thinking: { type: 'disabled' },
    })
    const text = res?.choices?.[0]?.message?.content ?? ''
    console.log(`✅ chat ${label} → "${String(text).trim().slice(0, 40)}" model=${res?.model ?? '?'}`)
    return true
  } catch (e) {
    console.log(`❌ chat ${label} → ${(e as Error).message.slice(0, 120)}`)
    return false
  }
}

// 1x1 red PNG
const RED_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function tryVision(zai: any, model: string) {
  try {
    const res = await zai.chat.completions.createVision({
      model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What color is this image? One word.' },
            { type: 'image_url', image_url: { url: RED_PNG } },
          ],
        },
      ],
      thinking: { type: 'disabled' },
    })
    const text = res?.choices?.[0]?.message?.content ?? ''
    console.log(`✅ vision ${model} → "${String(text).trim().slice(0, 40)}"`)
    return true
  } catch (e) {
    console.log(`❌ vision ${model} → ${(e as Error).message.slice(0, 120)}`)
    return false
  }
}

async function main() {
  const zai = await ZAI.create()
  for (const m of [undefined, 'glm-4-plus', 'glm-4-air', 'glm-4-flash', 'glm-4-long', 'glm-4.5v']) {
    await tryChat(zai, m)
  }
  await tryVision(zai, 'glm-4.5v')
  await tryVision(zai, 'glm-4v-plus')
}
main().catch((e) => {
  console.error('probe crashed:', e)
  process.exit(1)
})
