import ZAI from 'z-ai-web-dev-sdk'

/** Probe candidate backend models: completion, streaming, tool calls. */
async function probe(model: string) {
  try {
    const zai = await ZAI.create()

    // 1. plain completion
    const res = await zai.chat.completions.create({
      model,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      max_tokens: 20,
    })
    const text = res.choices?.[0]?.message?.content ?? ''
    console.log(`${model} basic => OK (${JSON.stringify(text).slice(0, 40)})`)

    // 2. stream + tool call (relay path)
    const stream = (await zai.chat.completions.create({
      model,
      messages: [{ role: 'user', content: 'List files in /tmp using the tool.' }],
      max_tokens: 400,
      thinking: { type: 'disabled' as const },
      stream: true as const,
      tools: [
        {
          type: 'function',
          function: {
            name: 'list_files',
            description: 'List files in a directory',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
        },
      ],
      tool_choice: 'auto',
    })) as ReadableStream<Uint8Array>

    const reader = stream.getReader()
    const dec = new TextDecoder()
    let sse = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      sse += dec.decode(value, { stream: true })
    }
    let finish = ''
    const tools: Record<number, { name: string; args: string }> = {}
    for (const line of sse.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('data:')) continue
      const payload = t.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const j = JSON.parse(payload)
        const c = j.choices?.[0]
        if (c?.finish_reason) finish = c.finish_reason
        const d = c?.delta || {}
        for (const tc of d.tool_calls ?? []) {
          const i = tc.index ?? 0
          tools[i] ??= { name: '', args: '' }
          if (tc.function?.name) tools[i].name += tc.function.name
          if (tc.function?.arguments) tools[i].args += tc.function.arguments
        }
      } catch {}
    }
    const tool = Object.values(tools)[0]
    console.log(`${model} stream+tools => finish=${finish || 'none'} tool=${tool ? tool.name + '(' + tool.args + ')' : 'none'}`)
  } catch (e: any) {
    console.log(`${model} => FAIL: ${String(e?.message || e).slice(0, 140)}`)
  }
}

async function main() {
  for (const m of ['glm-5.2', 'glm-5.3-flash']) await probe(m)
}
main()
