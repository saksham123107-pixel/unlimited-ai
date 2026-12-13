import ZAI from 'z-ai-web-dev-sdk';

async function main() {
  const zai = await ZAI.create();

  // Test 1: tool result round-trip (assistant tool_call + role:"tool" reply)
  try {
    const res = await zai.chat.completions.create({
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'What is the weather in Tokyo?' },
        {
          role: 'assistant',
          content: null as any,
          tool_calls: [
            {
              id: 'call_123',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_123', content: '{"temp_c": 22, "condition": "sunny"}' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get current weather for a city',
            parameters: {
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
            },
          },
        },
      ],
      max_tokens: 8192,
      thinking: { type: 'disabled' },
    });
    console.log('=== TOOL ROUND-TRIP OK ===');
    console.log('finish:', res.choices?.[0]?.finish_reason);
    console.log('content:', JSON.stringify(res.choices?.[0]?.message?.content).slice(0, 300));
    console.log('usage:', JSON.stringify(res.usage));
  } catch (e: any) {
    console.log('TOOL ROUND-TRIP FAILED:', e.message?.slice(0, 600));
  }

  // Test 2: big max_tokens (Claude Code sends 32000 sometimes)
  try {
    const res2 = await zai.chat.completions.create({
      messages: [{ role: 'user', content: 'Say OK.' }],
      max_tokens: 32000,
      thinking: { type: 'disabled' },
    });
    console.log('=== MAX_TOKENS 32000 OK ===:', JSON.stringify(res2.choices?.[0]?.message?.content).slice(0, 100));
  } catch (e: any) {
    console.log('MAX_TOKENS 32000 FAILED:', e.message?.slice(0, 300));
  }

  // Test 3: streaming with tools (check delta.tool_calls shape)
  try {
    const stream = (await zai.chat.completions.create({
      messages: [{ role: 'user', content: 'Check weather in Paris using the tool.' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get current weather for a city',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        },
      ],
      stream: true,
      thinking: { type: 'disabled' },
    })) as unknown as ReadableStream<Uint8Array>;
    console.log('=== STREAM WITH TOOLS (first 15 lines) ===');
    const reader = (stream as any).getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let lines = 0;
    let done = false;
    while (!done && lines < 15) {
      const r = await reader.read();
      if (r.done) break;
      buf += decoder.decode(r.value, { stream: true });
      const parts = buf.split('\n');
      buf = parts.pop() || '';
      for (const line of parts) {
        if (line.trim()) {
          console.log(line.slice(0, 260));
          lines++;
          if (line.includes('[DONE]')) done = true;
          if (lines >= 15) break;
        }
      }
    }
    try {
      await reader.cancel();
    } catch {}
  } catch (e: any) {
    console.log('STREAM TOOLS FAILED:', e.message?.slice(0, 300));
  }
  process.exit(0);
}

main();
