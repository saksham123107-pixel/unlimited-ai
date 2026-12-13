/**
 * Mock upstream that ALWAYS answers 429 — used to prove credential rotation:
 * with this mock saved as an extra key, the gateway must shift to the hosted
 * backend and still succeed. Run: bun run scripts/mock-429-upstream.ts
 */
Bun.serve({
  port: 9999,
  fetch() {
    return new Response(JSON.stringify({ error: { message: 'Too many requests, please try again later' } }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    })
  },
})
console.log('mock 429 upstream on http://127.0.0.1:9999 (every request → 429)')
