import ZAI from 'z-ai-web-dev-sdk';

async function testTools() {
  const zai = await ZAI.create();
  const res = await zai.chat.completions.create({
    messages: [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'What is the weather in Tokyo right now? Use the tool.' },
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
    thinking: { type: 'disabled' },
  });
  console.log('=== NON-STREAM RESPONSE (tools test) ===');
  console.log(JSON.stringify(res, null, 2).slice(0, 2500));
}

async function testStream() {
  const zai = await ZAI.create();
  const stream = (await zai.chat.completions.create({
    messages: [{ role: 'user', content: 'Count from 1 to 5, digits only.' }],
    stream: true,
    thinking: { type: 'disabled' },
  })) as unknown as ReadableStream<Uint8Array>;

  console.log('=== STREAM CHUNKS (first 12 lines) ===');
  const reader = (stream as any).getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let lines = 0;
  while (lines < 12) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n');
    buf = parts.pop() || '';
    for (const line of parts) {
      if (line.trim()) {
        console.log(line.slice(0, 200));
        lines++;
        if (lines >= 12) break;
      }
    }
  }
  try {
    await reader.cancel();
  } catch {}
}

async function main() {
  try {
    await testTools();
  } catch (e: any) {
    console.log('TOOLS TEST FAILED:', e.message?.slice(0, 500));
  }
  try {
    await testStream();
  } catch (e: any) {
    console.log('STREAM TEST FAILED:', e.message?.slice(0, 500));
  }
  process.exit(0);
}

main();
