/**
 * DeepSeek access layer — turns ONE DeepSeek token into gateway models.
 *
 * Two modes, auto-detected from the token shape:
 *   - official (token starts with `sk-`): the paid platform API at
 *     api.deepseek.com (OpenAI-compatible). Rock solid, supports streaming.
 *   - web (anything else, typically the `eyJ...` userToken from
 *     chat.deepseek.com browser localStorage): the free web chat, reverse
 *     engineered. Requires a session + a proof-of-work challenge per
 *     completion; the PoW is solved with DeepSeek's own WASM module
 *     (public/deepseek-pow.wasm) — no browser (Playwright) needed.
 *
 * Both modes emit OpenAI-shaped output (SSE bytes for streaming, a JSON
 * completion object otherwise) so the existing OpenAI→Anthropic translator
 * handles them unchanged.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { db } from '@/lib/db'
import { anthropicToOpenAI, type AnthropicRequest } from './translate'
import { browserCompletionStream } from './deepseek-browser'

const SETTING_DEEPSEEK_TOKEN = 'deepseekToken'

const OFFICIAL_BASE = 'https://api.deepseek.com'
const WEB_BASE = 'https://chat.deepseek.com'

const WEB_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  origin: 'https://chat.deepseek.com',
  referer: 'https://chat.deepseek.com/',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  'x-client-version': '2.4.2',
  'x-client-platform': 'web',
  accept: '*/*',
  'accept-language': 'en-US,en;q=0.9',
}

export type DeepseekMode = 'official' | 'web'

/** `sk-…` = official platform key; anything else = web chat userToken. */
export function detectMode(token: string): DeepseekMode {
  return token.trim().startsWith('sk-') ? 'official' : 'web'
}

export async function resolveDeepseekToken(): Promise<{ token: string; mode: DeepseekMode } | null> {
  let token = ''
  try {
    const row = await db.setting.findUnique({ where: { key: SETTING_DEEPSEEK_TOKEN } })
    token = row?.value ?? ''
  } catch {
    token = ''
  }
  if (!token) token = (process.env.DEEPSEEK_TOKEN ?? '').trim()
  token = token.trim()
  if (!token) return null
  return { token, mode: detectMode(token) }
}

async function getSettingRaw(): Promise<string | null> {
  const row = await db.setting.findUnique({ where: { key: SETTING_DEEPSEEK_TOKEN } })
  return row?.value ?? null
}

export { getSettingRaw as getDeepseekSetting }

// ---------------------------------------------------------------------------
// Official mode (api.deepseek.com — OpenAI-compatible)
// ---------------------------------------------------------------------------

function officialModelFor(id: string, thinking: boolean): { model: string; thinking: boolean } {
  // 2026-11 platform lineup: deepseek-flash (V4.1-Flash), deepseek-v4-pro.
  // Legacy chat/reasoner names map onto the current models.
  if (id === 'deepseek-chat') return { model: 'deepseek-flash', thinking: false }
  if (id === 'deepseek-reasoner') return { model: 'deepseek-flash', thinking: true }
  return { model: id, thinking }
}

async function officialCompletion(opts: {
  token: string
  modelId: string
  thinking: boolean
  messages: Array<{ role: string; content: unknown }>
  /** IDE tools (OpenAI function format) — passed through so agents can act. */
  tools?: Array<{ type: 'function'; function: { name: string; description?: string; parameters: unknown } }>
  toolChoice?: unknown
  stream: boolean
  temperature?: number
  topP?: number
  maxTokens?: number
}): Promise<unknown> {
  const { model, thinking } = officialModelFor(opts.modelId, opts.thinking)
  const res = await fetch(`${OFFICIAL_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${opts.token}`,
    },
    body: JSON.stringify({
      model,
      messages: opts.messages,
      stream: opts.stream,
      thinking: { type: thinking ? 'enabled' : 'disabled' },
      ...(opts.tools?.length ? { tools: opts.tools } : {}),
      ...(opts.toolChoice != null ? { tool_choice: opts.toolChoice } : {}),
      ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
      ...(opts.topP != null ? { top_p: opts.topP } : {}),
      ...(opts.maxTokens != null ? { max_tokens: opts.maxTokens } : {}),
    }),
    signal: opts.stream ? undefined : AbortSignal.timeout(120_000),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    if (res.status === 401 || res.status === 403) {
      throw new Error(`DeepSeek API rejected the key (status ${res.status}) — the token in the dashboard is invalid or expired`)
    }
    throw new Error(`DeepSeek API request failed with status ${res.status}: ${text.slice(0, 180)}`)
  }
  if (opts.stream) {
    if (!res.body) throw new Error('DeepSeek API returned an empty stream')
    return res.body // already OpenAI-format SSE — the translator eats it as-is
  }
  return res.json()
}

// ---------------------------------------------------------------------------
// Web mode (chat.deepseek.com — session + proof-of-work)
// ---------------------------------------------------------------------------

/** DeepSeek's own PoW wasm (extracted from the web app), 26 KB. */
let wasmSolver: Promise<{
  solve: (challenge: string, prefix: string, difficulty: number) => number
}> | null = null

function getSolver(): typeof wasmSolver extends null ? never : NonNullable<typeof wasmSolver> {
  if (!wasmSolver) {
    wasmSolver = (async () => {
      const candidates = [
        path.join(process.cwd(), 'public', 'deepseek-pow.wasm'),
        path.join(process.cwd(), 'deepseek-pow.wasm'),
      ]
      let buf: Buffer | null = null
      for (const p of candidates) {
        try {
          buf = await readFile(p)
          break
        } catch {
          // try next
        }
      }
      if (!buf) throw new Error('DeepSeek PoW wasm module not found in public/')
      // Node resolves BufferSource → Instance directly; Bun/others may return
      // { instance, module } — normalize so the server works on both.
      const compiled = (await WebAssembly.instantiate(buf, {})) as unknown as
        | WebAssembly.Instance
        | { instance: WebAssembly.Instance }
      const inst = 'exports' in compiled ? compiled : compiled.instance
      const ex = inst.exports as Record<string, CallableFunction & WebAssembly.Memory>
      const memory = ex.memory as WebAssembly.Memory
      const solve = (challenge: string, prefix: string, difficulty: number): number => {
        const enc = (s: string): { ptr: number; len: number } => {
          const bytes = Buffer.from(s, 'utf8')
          const ptr = ex.__wbindgen_export_0(bytes.length, 1) as number
          new Uint8Array(memory.buffer).set(bytes, ptr)
          return { ptr, len: bytes.length }
        }
        const retptr = ex.__wbindgen_add_to_stack_pointer(-16) as number
        try {
          const c = enc(challenge)
          const p = enc(prefix)
          ex.wasm_solve(retptr, c.ptr, c.len, p.ptr, p.len, difficulty)
          // Memory may have grown during the call — fresh views, read AFTER.
          const i32 = new Int32Array(memory.buffer)
          if (i32[retptr / 4] === 0) throw new Error('DeepSeek PoW solver found no answer for the challenge')
          const f64 = new Float64Array(memory.buffer)
          return Math.floor(f64[(retptr + 8) / 8])
        } finally {
          ex.__wbindgen_add_to_stack_pointer(16)
        }
      }
      return { solve }
    })()
  }
  return wasmSolver as NonNullable<typeof wasmSolver>
}

/** Test/observability hook: solve one challenge directly. */
export async function solvePoW(challenge: string, prefix: string, difficulty: number): Promise<number> {
  const solver = await getSolver()
  return solver.solve(challenge, prefix, difficulty)
}

interface PowChallenge {
  algorithm: string
  challenge: string
  salt: string
  difficulty: number
  expire_at?: number
  signature?: string
  target_path?: string
}

/** Fetch a fresh challenge and solve it → the x-ds-pow-response header value. */
export async function webPow(token: string, targetPath: string): Promise<string> {
  const res = await fetch(`${WEB_BASE}/api/v0/chat/create_pow_challenge`, {
    method: 'POST',
    headers: { ...WEB_HEADERS, authorization: `Bearer ${token}` },
    body: JSON.stringify({ target_path: targetPath }),
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status === 401 || res.status === 403) {
    throw new Error(`DeepSeek web rejected the token (${res.status}) — the token in the dashboard is invalid or expired; re-copy it from chat.deepseek.com localStorage`)
  }
  if (!res.ok) {
    throw new Error(`DeepSeek PoW challenge request failed with status ${res.status}`)
  }
  const data = (await res.json()) as { data?: { biz_data?: { challenge?: PowChallenge } } }
  const ch = data?.data?.biz_data?.challenge
  if (!ch?.challenge || !ch.salt) {
    throw new Error('DeepSeek PoW challenge response is missing fields — the web protocol may have changed')
  }
  const solver = await getSolver()
  const prefix = `${ch.salt}_${ch.expire_at ?? Math.floor(Date.now() / 1000)}_`
  const answer = solver.solve(ch.challenge, prefix, ch.difficulty ?? 144_000)
  return Buffer.from(
    JSON.stringify({
      algorithm: ch.algorithm,
      challenge: ch.challenge,
      salt: ch.salt,
      answer,
      signature: ch.signature ?? '',
      target_path: ch.target_path ?? targetPath,
    })
  ).toString('base64')
}

/** Chat sessions live server-side; one reusable session per token. */
const sessions = new Map<string, { id: string; created: number }>()
const SESSION_TTL_MS = 30 * 60_000

export async function webSession(token: string): Promise<string> {
  const cached = sessions.get(token)
  if (cached && Date.now() - cached.created < SESSION_TTL_MS) return cached.id
  const res = await fetch(`${WEB_BASE}/api/v0/chat_session/create`, {
    method: 'POST',
    headers: { ...WEB_HEADERS, authorization: `Bearer ${token}` },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(15_000),
  })
  if (res.status === 401 || res.status === 403) {
    throw new Error(`DeepSeek web rejected the token (${res.status}) — invalid or expired; re-copy it from chat.deepseek.com localStorage`)
  }
  if (!res.ok) {
    throw new Error(`DeepSeek session creation failed with status ${res.status}`)
  }
  const data = (await res.json()) as {
    code?: number
    msg?: string
    data?: { biz_data?: { id?: string; chat_session?: { id?: string } } }
  }
  const biz = data?.data?.biz_data
  const id = biz?.chat_session?.id ?? biz?.id
  if (!id) {
    if (data?.code === 40003 || /invalid token/i.test(String(data?.msg ?? ''))) {
      throw new Error(
        'DeepSeek web rejected the token (40003 INVALID_TOKEN) — the userToken is invalid or expired. Copy a FRESH one from chat.deepseek.com (DevTools → Application → Local Storage → userToken) into the dashboard.'
      )
    }
    throw new Error('DeepSeek session creation returned no id — the web protocol may have changed')
  }
  sessions.set(token, { id, created: Date.now() })
  return id
}

// ---------------------------------------------------------------------------
// Message flattening — DeepSeek web takes ONE prompt string in its native
// chat template (same markers the official web app uses).
// ---------------------------------------------------------------------------

const DS_BOS = '<｜begin▁of▁sentence｜>'
const DS_SYS = '<｜System｜>'
const DS_SYS_END = '<｜end▁of▁instructions｜>'
const DS_USER = '<｜User｜>'
const DS_ASST = '<｜Assistant｜>'
const DS_EOS = '<｜end▁of▁sentence｜>'
const DS_TOOL = '<｜Tool｜>'
const DS_TOOL_END = '<｜end▁of▁toolresults｜>'

type FlattenMsg = { role: string; content: unknown; tool_calls?: unknown }

function textOf(content: unknown): string {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
      .filter(Boolean)
      .join(' ')
  }
  return String(content)
}

export function flattenDsPrompt(messages: FlattenMsg[]): string {
  const parts: string[] = [DS_BOS]
  let lastRole = ''
  for (const msg of messages) {
    const role = String(msg?.role ?? '')
    const text = textOf(msg?.content)
    if (role === 'system') {
      if (text.trim()) parts.push(DS_SYS + text + DS_SYS_END)
      lastRole = 'system'
    } else if (role === 'user') {
      if (text.trim()) parts.push(DS_USER + text)
      lastRole = 'user'
    } else if (role === 'assistant') {
      if (text.trim()) parts.push(DS_ASST + text + DS_EOS)
      lastRole = 'assistant'
    } else if (role === 'tool') {
      // Tool results (zcode pointing at deepseek): keep them terse — the web
      // chat has no native tool protocol, so results ride as plain text.
      if (text.trim()) parts.push(DS_TOOL + text.slice(0, 2000) + DS_TOOL_END)
      lastRole = 'tool'
    }
  }
  if (lastRole !== 'assistant') parts.push(DS_ASST)
  return parts.join('')
}

// ---------------------------------------------------------------------------
// Web SSE parsing — DeepSeek streams a path-based patch protocol:
//   data: {"v":{...}}                                  → metadata, skip
//   data: {"p":"response/thinking_content","v":"嗯"}    → thinking delta
//   data: {"o":"APPEND","v":"，"}                       → append to last bucket
//   data: {"p":"response/content","o":"APPEND","v":"hi"} → answer delta
//   data: {"p":"response/status","v":"FINISHED"}        → done
//   event: title / event: toast                         → metadata / errors
// ---------------------------------------------------------------------------

export interface DsParseState {
  bucket: 'thinking' | 'content'
  content: string
  thinking: string
  finished: boolean
  toast: string
  lastEvent: string
}

export function newDsParseState(): DsParseState {
  return { bucket: 'content', content: '', thinking: '', finished: false, toast: '', lastEvent: '' }
}

/** Consume one SSE line; returns deltas to emit (null = nothing to emit). */
export function parseDsLine(line: string, st: DsParseState): { thinking?: string; content?: string } | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('event:')) {
    st.lastEvent = trimmed.slice(6).trim()
    return null
  }
  if (!trimmed.startsWith('data:')) return null
  const payload = trimmed.slice(5).trim()
  if (!payload || payload === '[DONE]') return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(payload) as Record<string, unknown>
  } catch {
    return null
  }
  if (st.lastEvent === 'toast') {
    st.toast = typeof obj?.v === 'string' ? obj.v : payload.slice(0, 200)
    st.lastEvent = ''
    return null
  }
  st.lastEvent = ''
  const v = obj?.v
  const p = typeof obj?.p === 'string' ? (obj.p as string) : ''
  if (v && typeof v === 'object') return null // metadata envelope
  if (p === 'response/status') {
    if (v === 'FINISHED' || v === 'FINISHED_BY_RPM_LIMIT') st.finished = true
    return null
  }
  if (typeof v !== 'string' || !v) return null
  if (p === 'response/thinking_content') {
    st.bucket = 'thinking'
    st.thinking += v
    return { thinking: v }
  }
  if (p === 'response/content') {
    st.bucket = 'content'
    st.content += v
    return { content: v }
  }
  // Continuation chunk (no path): append to the current bucket.
  if (st.bucket === 'thinking') {
    st.thinking += v
    return { thinking: v }
  }
  st.content += v
  return { content: v }
}

function estimateOutTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

const chunkBody = (id: string, created: number, model: string, delta: Record<string, unknown>) =>
  `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  })}\n\n`

/** Aggregate the full web SSE into one OpenAI completion object (non-stream). */
function stateToCompletion(st: DsParseState, model: string, inputTokens: number): Record<string, unknown> {
  let text = st.content
  if (!text && st.toast) text = `[DeepSeek] ${st.toast}`
  return {
    id: 'chatcmpl-ds-web',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: inputTokens, completion_tokens: estimateOutTokens(text), total_tokens: inputTokens + estimateOutTokens(text) },
  }
}

// ---------------------------------------------------------------------------
// Web completion — session + PoW + SSE, with one session-recreate retry
// ---------------------------------------------------------------------------

interface WebCallOpts {
  token: string
  prompt: string
  thinking: boolean
  temperature?: number
  topP?: number
  maxTokens?: number
}

async function webCompletionStream(opts: WebCallOpts): Promise<ReadableStream<Uint8Array>> {
  const token = opts.token
  const send = async (): Promise<Response> => {
    const sessionId = await webSession(token)
    const pow = await webPow(token, '/api/v0/chat/completion')
    return fetch(`${WEB_BASE}/api/v0/chat/completion`, {
      method: 'POST',
      headers: {
        ...WEB_HEADERS,
        authorization: `Bearer ${token}`,
        referer: `https://chat.deepseek.com/a/chat/s/${sessionId}`,
        'x-ds-pow-response': pow,
      },
      body: JSON.stringify({
        chat_session_id: sessionId,
        parent_message_id: null,
        prompt: opts.prompt,
        ref_file_ids: [],
        thinking_enabled: opts.thinking,
        search_enabled: false,
        model_type: 'default',
        ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
        ...(opts.topP != null ? { top_p: opts.topP } : {}),
        ...(opts.maxTokens != null ? { max_tokens: opts.maxTokens } : {}),
      }),
    })
  }

  let res = await send()
  if (res.status === 401 || res.status === 403) {
    throw new Error(`DeepSeek web rejected the token (${res.status}) — invalid or expired; re-copy it from chat.deepseek.com localStorage`)
  }
  if (!res.ok && res.status !== 429 && res.status < 500) {
    // Possibly a dead session — recreate once and try again.
    sessions.delete(token)
    res = await send()
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`API request failed with status ${res.status}: ${text.slice(0, 160)}`)
  }
  if (!res.body) throw new Error('DeepSeek web returned an empty response body')

  // DeepSeek answers business errors with HTTP 200 + a bare JSON body like
  // {"code":40003,"msg":"INVALID_TOKEN"} — detect that on the first chunk
  // instead of silently returning an empty answer.
  const reader = res.body.getReader()
  const first = await reader.read()
  if (!first.done) {
    const head = new TextDecoder().decode(first.value)
    if (head.trimStart().startsWith('{')) {
      try {
        const j = JSON.parse(head) as { code?: number; msg?: string }
        if (typeof j.code === 'number' && j.code !== 0) {
          const hint = j.code === 40003 ? ' — the userToken is invalid or expired; paste a fresh one from chat.deepseek.com' : ''
          throw new Error(`DeepSeek web rejected the request (code ${j.code}: ${j.msg ?? 'error'})${hint}`)
        }
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('DeepSeek web rejected')) throw e
        // not a business-error JSON — fall through and treat as SSE
      }
    }
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (!first.done) controller.enqueue(first.value)
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            controller.enqueue(value)
          }
          controller.close()
        } catch (e) {
          controller.error(e)
        }
      })()
    },
  })
  return body
}

// ---------------------------------------------------------------------------
// Public entry — one call for both modes
// ---------------------------------------------------------------------------

export interface DeepseekCall {
  body: AnthropicRequest
  /** Catalog id: deepseek-chat | deepseek-reasoner (or any official passthrough). */
  modelId: string
  thinking: boolean
  stream: boolean
}

export async function deepseekCompletion(opts: DeepseekCall): Promise<unknown> {
  const resolved = await resolveDeepseekToken()
  if (!resolved) {
    throw new Error(
      'DeepSeek token is not configured — paste it in the dashboard (Settings → DeepSeek token) or set DEEPSEEK_TOKEN'
    )
  }
  const openai = anthropicToOpenAI(opts.body)
  const inputTokens = Math.max(1, Math.ceil(JSON.stringify(openai.messages).length / 4))

  if (resolved.mode === 'official') {
    return officialCompletion({
      token: resolved.token,
      modelId: opts.modelId,
      thinking: opts.thinking,
      messages: openai.messages as Array<{ role: string; content: unknown }>,
      tools: openai.tools,
      toolChoice: openai.tool_choice,
      stream: opts.stream,
      temperature: opts.body.temperature,
      topP: opts.body.top_p,
      maxTokens: opts.body.max_tokens,
    })
  }

  // ---- web mode ----
  const prompt = flattenDsPrompt(openai.messages as FlattenMsg[])

  // Transport ladder: REAL browser session first (survives DeepSeek's
  // anti-automation token kills, follows site-side token rotation), then the
  // direct HTTP protocol as fallback (fast path, works when the environment
  // isn't flagged). Set DS_BROWSER=off to force direct.
  let stream: ReadableStream<Uint8Array> | null = null
  let transportError: string | null = null
  if ((process.env.DS_BROWSER ?? 'on') !== 'off') {
    try {
      stream = await browserCompletionStream({
        token: resolved.token,
        prompt,
        thinking: opts.thinking,
      })
    } catch (e) {
      transportError = e instanceof Error ? e.message : String(e)
    }
  }
  if (!stream) {
    try {
      stream = await webCompletionStream({
        token: resolved.token,
        prompt,
        thinking: opts.thinking,
        temperature: opts.body.temperature,
        topP: opts.body.top_p,
        maxTokens: opts.body.max_tokens,
      })
    } catch (e) {
      const direct = e instanceof Error ? e.message : String(e)
      const both = transportError ? ` (browser session: ${transportError.slice(0, 160)})` : ''
      throw new Error(`${direct}${both}`)
    }
  }

  const id = `chatcmpl-ds-${Date.now().toString(36)}`
  const created = Math.floor(Date.now() / 1000)

  if (!opts.stream) {
    // Non-stream: aggregate the same protocol, return a completion object.
    const reader = stream.getReader()
    const st = newDsParseState()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) parseDsLine(line, st)
    }
    return stateToCompletion(st, opts.modelId, inputTokens)
  }

  // Stream: translate the patch protocol into OpenAI SSE chunks.
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const st = newDsParseState()
      const dec = new TextDecoder()
      let buf = ''
      let emitted = 0
      const push = (delta: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(chunkBody(id, created, opts.modelId, delta)))
      }
      try {
        const reader = stream.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) {
            const delta = parseDsLine(line, st)
            if (!delta) continue
            if (delta.thinking) push({ reasoning_content: delta.thinking })
            if (delta.content) {
              push({ content: delta.content })
              emitted++
            }
          }
        }
        if (!emitted && st.toast) {
          push({ content: `[DeepSeek] ${st.toast}` })
        }
        push({
          content: '',
          finish_reason: 'stop',
        })
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created,
              model: opts.modelId,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: inputTokens, completion_tokens: estimateOutTokens(st.content) },
            })}\n\n`
          )
        )
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      } catch (e) {
        controller.error(e)
      }
    },
  })
}
