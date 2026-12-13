// Mock Anthropic-compatible server to verify 9Router custom-provider wiring.
// Logs every request path so we can see exactly what 9Router appends to baseUrl.
const http = require('http');
let hits = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    hits.push({ method: req.method, path: req.url, auth: req.headers['x-api-key'] || req.headers['authorization'] || null });
    console.log(`[mock] ${req.method} ${req.url} auth=${hits[hits.length - 1].auth}`);
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch {}
    const model = body.model || 'mock-model';
    // Anthropic Messages response
    const anthropicResp = {
      id: 'msg_mock_' + Date.now(),
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: 'MOCK-OK routed fine: ' + req.url }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 9 },
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(anthropicResp));
  });
});
server.listen(9999, '127.0.0.1', () => console.log('[mock] listening on 127.0.0.1:9999'));
