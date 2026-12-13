/**
 * Gateway-executed tools — "server-side MCP" for the prime-nolimit shim lane.
 *
 * The IDE executes IDE-side tools (Read/Bash/Grep/…). But the model often
 * needs things the IDE cannot do: live web search, web page reads, and MCP
 * tool servers. This module gives the RELAY its own tool registry:
 *
 *   1. Built-ins: web_search (upstream platform search), web_fetch (fetch +
 *      HTML→text). Always available, zero config.
 *   2. MCP servers: HTTP (Streamable) MCP endpoints configured via the
 *      PRIME_MCP_SERVERS env var — JSON array of {"name":"…","url":"…"},
 *      or comma/newline separated URLs (name derived from the host).
 *      The relay speaks JSON-RPC 2.0: initialize → notifications/initialized
 *      → tools/list → tools/call, keeping the MCP-Session-Id per server
 *      (10 min TTL, transparent re-init on session loss).
 *
 * Injection rule: a gateway tool is offered to the model ONLY if the request
 * does not already provide a tool with the same name (the IDE wins — it
 * executes what it knows). In the shim lane the model calls them with the
 * same <<<TOOL_CALL>>> block; the relay executes and feeds the result back
 * as a "[Tool result]" user message until the model either calls an IDE
 * tool or answers in plain text.
 */

// ---------------- tool def ----------------

export interface GatewayToolDef {
  name: string
  description: string
  /** JSON schema for the arguments object. */
  schema: Record<string, unknown>
  kind: 'builtin' | 'mcp'
  execute(args: Record<string, unknown>): Promise<string>
}

const RESULT_CAP = 6000

// ---------------- built-in: web_search ----------------

interface SearchHit {
  title?: string
  url?: string
  snippet?: string
}

function pickStr(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

export async function builtinWebSearch(args: Record<string, unknown>): Promise<string> {
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (!query) return 'ERROR: web_search needs {"query":"…"} — e.g. {"query":"PE file format sections"}'
  try {
    // Lazy import: keeps the Prisma/db layer out of unit-test imports.
    const { getZAI } = await import('./ai')
    const zai = await getZAI()
    const fns = (zai as unknown as { functions?: { invoke(name: string, args: unknown): Promise<unknown> } }).functions
    if (!fns?.invoke) throw new Error('upstream SDK has no functions API')
    const raw = (await fns.invoke('web_search', { query, num: 8 })) as unknown
    const list: SearchHit[] = Array.isArray(raw)
      ? (raw as SearchHit[])
      : Array.isArray((raw as { data?: SearchHit[] })?.data)
        ? (raw as { data: SearchHit[] }).data
        : []
    if (!list.length) return `web_search "${query}": no results.`
    const lines = list.slice(0, 8).map((h, i) => {
      const title = pickStr(h as Record<string, unknown>, ['title', 'name']) || '(untitled)'
      const url = pickStr(h as Record<string, unknown>, ['url', 'link'])
      const snippet = pickStr(h as Record<string, unknown>, ['snippet', 'content', 'description'])
      return `${i + 1}. ${title}${url ? `\n   ${url}` : ''}${snippet ? `\n   ${snippet.slice(0, 300)}` : ''}`
    })
    return `web_search "${query}" — top results:\n${lines.join('\n')}`
  } catch (e) {
    return `web_search failed: ${e instanceof Error ? e.message : String(e)}`
  }
}

// ---------------- built-in: web_fetch ----------------

export async function builtinWebFetch(args: Record<string, unknown>): Promise<string> {
  const url = typeof args.url === 'string' ? args.url.trim() : ''
  if (!/^https?:\/\//i.test(url)) return 'ERROR: web_fetch needs {"url":"https://…"}'
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (PrimeGateway agent; web_fetch tool)', accept: 'text/html,application/json,text/plain,*/*' },
      signal: AbortSignal.timeout(20_000),
      redirect: 'follow',
    })
    const ctype = res.headers.get('content-type') ?? ''
    const body = (await res.text()).slice(0, 400_000)
    if (!res.ok) return `web_fetch ${url} → HTTP ${res.status}: ${body.slice(0, 300)}`
    let text: string
    if (ctype.includes('html')) {
      text = body
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim()
    } else {
      text = body.trim()
    }
    return text ? `web_fetch ${url} (HTTP ${res.status}, ${ctype || 'unknown type'}):\n${text.slice(0, 4000)}` : `web_fetch ${url}: empty page.`
  } catch (e) {
    return `web_fetch failed: ${e instanceof Error ? e.message : String(e)}`
  }
}

export const BUILTIN_TOOLS: GatewayToolDef[] = [
  {
    name: 'web_search',
    description: 'Live web search. Use for docs, file formats, error messages, RE tooling, unknown APIs.',
    schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    kind: 'builtin',
    execute: builtinWebSearch,
  },
  {
    name: 'web_fetch',
    description: 'Fetch a web page/API as clean text. Use to read a URL found by web_search or in the binary.',
    schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    kind: 'builtin',
    execute: builtinWebFetch,
  },
]

// ---------------- MCP client (Streamable HTTP, JSON-RPC 2.0) ----------------

interface McpSession {
  url: string
  sessionId: string | null
  tools: GatewayToolDef[]
  fetchedAt: number
}

const mcpCache = new Map<string, McpSession>()
const MCP_TTL_MS = 10 * 60_000
const MCP_RPC_VERSION = '2025-06-18'

function sanitizeNamePart(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'srv'
}

function nameFromUrl(u: string): string {
  try {
    const h = new URL(u).hostname
    return sanitizeNamePart(h)
  } catch {
    return 'mcp'
  }
}

/** Parse PRIME_MCP_SERVERS: JSON array of {name,url} / strings, or a list of URLs. */
export function parseMcpServerConfig(raw = process.env.PRIME_MCP_SERVERS ?? ''): { name: string; url: string }[] {
  const s = raw.trim()
  if (!s) return []
  try {
    const j = JSON.parse(s) as unknown
    if (Array.isArray(j)) {
      return j
        .map((e) => {
          if (typeof e === 'string') return { name: nameFromUrl(e), url: e }
          const o = (e ?? {}) as { name?: string; url?: string }
          return { name: sanitizeNamePart(o.name || nameFromUrl(String(o.url || ''))), url: String(o.url || '') }
        })
        .filter((e) => e.url)
    }
  } catch {
    // fall through: plain list
  }
  return s
    .split(/[\n,]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((u) => ({ name: nameFromUrl(u), url: u }))
}

/** Accept application/json or an SSE frame — return the JSON-RPC message. */
function parseSseOrJson(text: string): Record<string, unknown> {
  const t = text.trim()
  if (t.startsWith('{')) return JSON.parse(t) as Record<string, unknown>
  const lines = t.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim()
      if (payload && payload !== '[DONE]') {
        try {
          return JSON.parse(payload) as Record<string, unknown>
        } catch {
          // keep scanning backwards
        }
      }
    }
  }
  throw new Error('MCP: unparseable response')
}

async function jsonRpc(
  url: string,
  sessionId: string | null,
  body: Record<string, unknown>,
  timeoutMs: number
): Promise<{ json: Record<string, unknown>; sessionId: string | null }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_RPC_VERSION,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const headerSid = res.headers.get('mcp-session-id')
  const text = await res.text()
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 200)}`)
  const json = text.trim() ? parseSseOrJson(text) : {}
  return { json, sessionId: headerSid ?? sessionId }
}

function rpcError(json: Record<string, unknown>): string | null {
  const err = json.error as { code?: unknown; message?: unknown } | undefined
  if (err) return `MCP error ${String(err.code ?? '')}: ${String(err.message ?? 'unknown')}`
  return null
}

async function initSession(url: string, serverName: string): Promise<McpSession> {
  const init = await jsonRpc(url, null, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: MCP_RPC_VERSION,
      capabilities: {},
      clientInfo: { name: 'prime-ai-gateway', version: '1.0.0' },
    },
  }, 15_000)
  const initErr = rpcError(init.json)
  if (initErr) throw new Error(initErr)
  const sessionId = init.sessionId
  // notifications/initialized — fire and forget; failures here are non-fatal.
  await jsonRpc(url, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' }, 10_000).catch(() => undefined)
  const list = await jsonRpc(url, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, 15_000)
  const listErr = rpcError(list.json)
  if (listErr) throw new Error(listErr)
  const toolsRaw = (list.json.result as { tools?: unknown } | undefined)?.tools
  const tools = Array.isArray(toolsRaw) ? toolsRaw : []
  const defs: GatewayToolDef[] = tools
    .map((t) => t as { name?: string; description?: string; inputSchema?: Record<string, unknown> })
    .filter((t) => typeof t.name === 'string' && t.name)
    .map((t) => ({
      name: `mcp_${serverName}_${sanitizeNamePart(t.name!)}`,
      description: `${t.description ?? 'MCP tool'} (via MCP server "${serverName}")`,
      schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object' },
      kind: 'mcp' as const,
      execute: async (args: Record<string, unknown>) => mcpCallTool(url, serverName, t.name!, args),
    }))
  return { url, sessionId, tools: defs, fetchedAt: Date.now() }
}

async function getMcpSession(url: string, serverName: string, force = false): Promise<McpSession> {
  const cached = mcpCache.get(url)
  if (!force && cached && Date.now() - cached.fetchedAt < MCP_TTL_MS) return cached
  const fresh = await initSession(url, serverName)
  mcpCache.set(url, fresh)
  return fresh
}

async function mcpCallTool(url: string, serverName: string, toolName: string, args: Record<string, unknown>): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const sess = await getMcpSession(url, serverName, attempt > 0) // 2nd try re-initializes
      const call = await jsonRpc(url, sess.sessionId, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }, 60_000)
      const callErr = rpcError(call.json)
      if (callErr) return `ERROR ${callErr}`
      const result = (call.json.result ?? {}) as {
        content?: { type?: string; text?: string }[]
        isError?: boolean
      }
      const text = (result.content ?? [])
        .map((c) => (typeof c?.text === 'string' ? c.text : c?.type === 'text' ? String((c as { text?: unknown }).text ?? '') : ''))
        .filter(Boolean)
        .join('\n')
      if (result.isError) return `ERROR ${text || 'tool reported failure'}`
      return text || '(empty MCP result)'
    } catch (e) {
      if (attempt === 1) return `ERROR MCP ${toolName} failed: ${e instanceof Error ? e.message : String(e)}`
      // else: retry with a fresh session
    }
  }
  return `ERROR MCP ${toolName} failed`
}

export async function listMcpTools(force = false): Promise<GatewayToolDef[]> {
  const servers = parseMcpServerConfig()
  if (!servers.length) return []
  const all = await Promise.all(
    servers.map(async (s) => {
      try {
        return (await getMcpSession(s.url, s.name, force)).tools
      } catch (e) {
        // A dead MCP server must never break the chat lane.
        return []
      }
    })
  )
  return all.flat()
}

// ---------------- registry / dispatch ----------------

/**
 * Gateway tools offered for THIS request: built-ins + MCP tools whose name
 * is not already provided by the IDE (the IDE executes what it knows).
 */
export async function listGatewayTools(requestToolNames: string[]): Promise<GatewayToolDef[]> {
  const taken = new Set(requestToolNames.map((n) => n.toLowerCase()))
  const out: GatewayToolDef[] = []
  for (const b of BUILTIN_TOOLS) if (!taken.has(b.name.toLowerCase())) out.push(b)
  try {
    for (const m of await listMcpTools()) if (!taken.has(m.name.toLowerCase())) out.push(m)
  } catch {
    // MCP layer problems never break the chat lane
  }
  return out
}

export function findGatewayTool(tools: GatewayToolDef[], name: string): GatewayToolDef | undefined {
  return tools.find((t) => t.name === name)
}

/** Run a gateway tool — never throws; errors come back as text the model can read. */
export async function executeGatewayTool(tool: GatewayToolDef, args: Record<string, unknown>): Promise<string> {
  try {
    const out = await tool.execute(args ?? {})
    return typeof out === 'string' && out ? out.slice(0, RESULT_CAP) : '(empty result)'
  } catch (e) {
    return `ERROR ${tool.name} crashed: ${e instanceof Error ? e.message : String(e)}`
  }
}

/** Compact per-tool arg hint from the JSON schema, e.g. {"query":"…"} */
function argHint(schema: Record<string, unknown>): string {
  const props = (schema?.properties ?? {}) as Record<string, unknown>
  const req = Array.isArray(schema?.required) ? (schema.required as string[]) : []
  const parts = Object.keys(props).slice(0, 4).map((k) => `"${k}":"…"${req.includes(k) ? '' : '?'}`
  )
  return parts.length ? `{${parts.join(',')}}` : '{}'
}

/** System-prompt section teaching the shim model the server-side tools. */
export function gatewayToolsPrompt(tools: GatewayToolDef[]): string {
  if (!tools.length) return ''
  const lines = tools.map((t) => `- ${t.name} ${argHint(t.schema)} — ${t.description}`)
  return [
    '## Gateway tools (executed by the relay server)',
    'You ALSO have server-side tools below. Call them EXACTLY like IDE tools — same <<<TOOL_CALL>>> block. The result comes back as a "[Tool result]" line and you continue.',
    ...lines,
    'Use them whenever the task needs outside information (docs, file formats, error messages, URLs found in the target). NEVER fabricate their results.',
  ].join('\n')
}

/** Convert gateway tools to OpenAI function defs (Lane A native FC support). */
export function gatewayToolsAsOpenAI(tools: GatewayToolDef[]): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
  return tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.schema } }))
}

/** Test hook — drop cached MCP sessions. */
export function __resetGatewayCachesForTest(): void {
  mcpCache.clear()
}
