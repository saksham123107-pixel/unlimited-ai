// Tests for gateway-executed tools (server-side "MCP"): built-ins, MCP HTTP
// client, injection filtering, and the shim-lane execution loop. Fully local
// — mock MCP server + mock web server + mock ollama upstream, no real
// upstream/IDE traffic.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  parseMcpServerConfig,
  listGatewayTools,
  executeGatewayTool,
  gatewayToolsPrompt,
  __resetGatewayCachesForTest,
} from '../src/lib/relay/gateway-tools'
import { ollamaCompletion } from '../src/lib/relay/ollama'

let pass = 0
let fail = 0
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { pass++; console.log(`  ok  ${label}`) }
  else { fail++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
}

// ---------------- mock servers ----------------
const captured: { url?: string; body?: any }[] = []
let webPort = 0 // assigned in main; read by the ollama mock callback below

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

// MCP mock — minimal Streamable HTTP JSON-RPC endpoint.
const mcpServer = http.createServer(async (req, res) => {
  const raw = await readBody(req)
  let msg: any = {}
  try { msg = JSON.parse(raw) } catch { /* notification with bad body */ }
  const reply = (result: unknown) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  }
  if (msg.method === 'initialize') {
    res.setHeader('mcp-session-id', 'sess-1')
    reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'testsrv', version: '1.0' } })
  } else if (msg.method === 'notifications/initialized') {
    res.statusCode = 202
    res.end()
  } else if (msg.method === 'tools/list') {
    reply({
      tools: [{
        name: 'read_notes',
        description: 'Read a notes file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      }],
    })
  } else if (msg.method === 'tools/call') {
    reply({ content: [{ type: 'text', text: `NOTES-CONTENT-MARKER path=${msg.params?.arguments?.path}` }] })
  } else {
    res.statusCode = 400
    res.end('bad method')
  }
})

// Web mock — a tiny HTML page for web_fetch.
const webServer = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html')
  res.end('<html><body><h1>TITLE</h1><p>PRIME-PAGE-MARKER plain text</p></body></html>')
})

// Ollama mock — call 1 emits a shim web_fetch block, call 2 answers.
const ollamaServer = http.createServer(async (req, res) => {
  const raw = await readBody(req)
  let body: any = {}
  try { body = JSON.parse(raw) } catch { /* ignore */ }
  captured.push({ url: req.url, body })
  const reply = (content: string | null, toolCalls?: unknown[]) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({
      id: 'chatcmpl-mock', object: 'chat.completion', created: 0, model: 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    }))
  }
  if (captured.length === 1) {
    // simulate the stop-sequence cut: block without <<<END>>>
    reply(`Let me check that page.\n<<<TOOL_CALL>>>{"name":"web_fetch","arguments":{"url":"http://127.0.0.1:${webPort}/hello"}}`)
  } else {
    reply('The page says: PRIME-PAGE-MARKER. Done.')
  }
})

async function main(): Promise<void> {
const mcpPort = await listen(mcpServer)
webPort = await listen(webServer)
const ollamaPort = await listen(ollamaServer)
const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`

// ---------------- env ----------------
process.env.PRIME_NOLIMIT_BASE_URL = `http://127.0.0.1:${ollamaPort}/v1`
process.env.PRIME_MCP_SERVERS = JSON.stringify([{ name: 'testsrv', url: mcpUrl }])
__resetGatewayCachesForTest()

// 1. config parsing
check('JSON config parsed', parseMcpServerConfig().length === 1 && parseMcpServerConfig()[0].name === 'testsrv')
check('comma-list fallback parses', parseMcpServerConfig('http://a.example/mcp, http://b.example/mcp').length === 2)
check('empty env → no servers', parseMcpServerConfig('').length === 0)

// 2. injection filtering: IDE already has web_fetch → excluded; web_search + MCP tool included
const ideNames = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'web_fetch']
const gw = await listGatewayTools(ideNames)
check('web_fetch excluded (IDE provides it)', !gw.some((t) => t.name === 'web_fetch'))
check('web_search offered', gw.some((t) => t.name === 'web_search'))
check('MCP tool offered with prefix', gw.some((t) => t.name === 'mcp_testsrv_read_notes'))

// 3. built-in web_fetch executes against the mock web server
const wf = gw.find((t) => t.name === 'web_search') // reuse list to grab defs properly below
const all = await listGatewayTools(['Read'])
const webFetchDef = all.find((t) => t.name === 'web_fetch')!
const fetched = await executeGatewayTool(webFetchDef, { url: `http://127.0.0.1:${webPort}/hello` })
check('web_fetch returns page text', fetched.includes('PRIME-PAGE-MARKER') && fetched.includes('TITLE'), fetched.slice(0, 120))
check('web_fetch strips HTML tags', !/<h1>|<p>/.test(fetched))
const badFetch = await executeGatewayTool(webFetchDef, { url: 'not-a-url' })
check('web_fetch bad url → readable error', badFetch.startsWith('ERROR'))

// 4. MCP tools/call round-trip
const mcpDef = gw.find((t) => t.name === 'mcp_testsrv_read_notes')!
const mcpResult = await executeGatewayTool(mcpDef, { path: 'C:\\notes.txt' })
check('MCP tools/call returns text', mcpResult.includes('NOTES-CONTENT-MARKER path=C:\\notes.txt'), mcpResult)

// 5. prompt section renders args hints + tool list
const prompt = gatewayToolsPrompt(gw)
check('gateway prompt lists both tools', prompt.includes('web_search {"query":"…"}') && prompt.includes('mcp_testsrv_read_notes {"path":"…"}'))

// 6. E2E shim loop: model → web_fetch (relay executes) → result fed back → final answer
// NOTE: the IDE does NOT provide web_fetch here — that's why the relay owns it.
const body = {
  model: 'prime-nolimit',
  max_tokens: 300,
  system: 'You are Prime.',
  messages: [{ role: 'user' as const, content: `Fetch http://127.0.0.1:${webPort}/hello and tell me what it says.` }],
  tools: [
    { name: 'Bash', description: 'run command', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  ],
} as never
const out = (await ollamaCompletion({ body, stream: false })) as {
  choices?: { message?: { content?: string | null; tool_calls?: unknown[] } }[]
}
const finalText = out?.choices?.[0]?.message?.content ?? ''
check('loop returns final text answer', finalText.includes('PRIME-PAGE-MARKER') && !out?.choices?.[0]?.message?.tool_calls?.length, finalText.slice(0, 120))
check('upstream got 2 requests', captured.length === 2, String(captured.length))
const sys1 = String(captured[0]?.body?.messages?.[0]?.content ?? '')
check('request 1 taught gateway tools', sys1.includes('Gateway tools') && sys1.includes('web_search') && sys1.includes('mcp_testsrv_read_notes'))
const msgs2 = captured[1]?.body?.messages ?? []
check('request 2 carries [Tool result] with fetched page', msgs2.some((m: any) => m.role === 'user' && String(m.content).includes('[Tool result] web_fetch returned:') && String(m.content).includes('PRIME-PAGE-MARKER')))

mcpServer.close()
webServer.close()
ollamaServer.close()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('FATAL', e)
  process.exit(1)
})
