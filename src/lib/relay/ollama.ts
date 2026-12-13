/**
 * "prime-nolimit" backend — the owner's OWN Ollama server, reached through
 * an ngrok tunnel, exposed via its OpenAI-compatible API (/v1).
 *
 * Config (env overrides, else these defaults):
 *   PRIME_NOLIMIT_BASE_URL  default https://palm-composed-atom.ngrok-free.dev/v1
 *   PRIME_NOLIMIT_API_KEY   default ollama
 *   PRIME_NOLIMIT_MODEL     default huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct
 *
 * MODEL SWAP RESILIENCE: the owner swaps community models on the Ollama
 * server frequently. resolveUpstreamModel() probes /v1/models (60 s cache)
 * and, whenever the configured name is not pulled, transparently falls back
 * to the first available model — a swap needs ZERO gateway changes.
 *
 * TOOL CALLING — the hard part. Uncensored community GGUFs often ship chat
 * templates WITHOUT tool support, so Ollama silently ignores the `tools`
 * param and the model starts NARRATING tool calls as text (raw JSON in the
 * chat, fabricated command output). To make IDE agents work regardless of
 * the template, this relay uses a two-lane strategy whenever the request
 * carries tools:
 *
 *   Lane A (native): the tools ARE sent upstream. If the server/template
 *     supports them, the response comes back with message.tool_calls and is
 *     forwarded untouched — best quality.
 *   Lane B (shim): the system prompt additionally defines an exact text
 *     protocol (<<<TOOL_CALL>>>{json}<<<END>>>) and generation is cut at
 *     <<<END>>> with a stop sequence, which makes fabricated tool OUTPUT
 *     impossible. The relay parses that block out of the text and converts
 *     it into a REAL OpenAI tool_calls completion — the IDE executes a real
 *     tool exactly as if the model were natively capable.
 *
 * In shim mode the request is made non-stream internally (even when the IDE
 * asked for a stream) so the whole text can be parsed; the route already
 * synthesizes a proper SSE sequence from a JSON completion, so the client
 * still sees a normal stream. History with tool_calls / role:"tool" is
 * flattened to plain text so even a tool-less template can follow the loop.
 */

import { anthropicToOpenAI, genId, type AnthropicRequest, type OpenAIMessage } from './translate'
import { parseHostLines } from './ai'
import { executeGatewayTool, findGatewayTool, gatewayToolsAsOpenAI, gatewayToolsPrompt, listGatewayTools, type GatewayToolDef } from './gateway-tools'
import { agentPromptBlock } from './agent-prompt'

const DEFAULT_BASE_URL = 'https://palm-composed-atom.ngrok-free.dev/v1'
const DEFAULT_API_KEY = 'ollama'
const DEFAULT_MODEL = 'huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct'
// prime-gemma serves VladimirGav/gemma4-26b-16GB-VRAM-Uncensored from the SAME
// tunnel — see models.ts; only the catalog backend differs.

const CALL_OPEN = '<<<TOOL_CALL>>>'
const CALL_CLOSE = '<<<END>>>'
const ARG_CLOSE = '<<<END_ARG>>>'

/**
 * Raw-value side channel: `<<<ARG name>>>…raw…<<<END_ARG>>>` blocks that
 * follow the JSON inside a tool-call block. Small models cannot reliably
 * JSON-escape long/multi-line values (a whole Python file inside
 * {"content":"…"} breaks on the docstring quotes) — the call then parses
 * as garbage, nothing executes, and the turn dies. ARG blocks carry such
 * values VERBATIM; the relay splices them into the parsed arguments.
 */
const ARG_BLOCK_RE = /<<<ARG\s+([A-Za-z_][\w.-]*)\s*>>>\r?\n?([\s\S]*?)\r?\n?<<<END_ARG>>>/g

/**
 * Bounced back to the model when it answers with an ANNOUNCE-ONLY message
 * ("Now let me create a task to extract...:" with no tool call block). That
 * dead text stalls the agent loop — the user sees "worked for 9m" and no
 * action. One nudge per request makes the next generation START with the
 * block instead of the plan.
 */
const NUDGE_PROMPT = [
  '[System] Your previous message only ANNOUNCED an action — it contained NO tool call block, so NOTHING was executed. Announcements are dead text the harness cannot run.',
  `Respond NOW with your first action as the protocol block: start with ${CALL_OPEN}, then {"name":"...","arguments":{...}}, then ${CALL_CLOSE} — and nothing else.`,
  `For long or multi-line values (file content, long commands) do NOT put them in the JSON — close the JSON after the small args, put the raw value in a ${'<<<ARG name>>>'}...${ARG_CLOSE} block, then ${CALL_CLOSE}.`,
  'No permission-asking, no plan description, no restating the task. Just the block.',
].join('\n')

/**
 * Bounced back when the model DID start a tool call block but the JSON died —
 * stray "}", unescaped quotes, output cut off mid-block. The raw garbage then
 * leaks into the IDE as the assistant message and nothing executes (the owner
 * sees the raw <<<TOOL_CALL>>> fragment). One bounce, then give up gracefully.
 */
const BROKEN_NUDGE_PROMPT = [
  '[System] Your previous output contained a MALFORMED tool call block — broken or truncated JSON (stray "}", unescaped quotes, cut off mid-block). NOTHING was executed and the raw garbage leaked to the user.',
  `Re-emit the SAME action now as ONE complete block: ${CALL_OPEN}{"name":"Tool","arguments":{"small_arg":"short value"}}${CALL_CLOSE} — JSON on a single line, valid, nothing after ${CALL_CLOSE}.`,
  `Any value longer than ~160 chars or holding quotes/newlines/backslashes (file content, subagent prompts, Windows paths) MUST NOT go inside the JSON. Close the JSON after the small args, then: ${'<<<ARG argname>>>'} on its own line, the value VERBATIM (no escaping), then ${ARG_CLOSE}, then ${CALL_CLOSE}.`,
  'No prose before the block, no text after it. One block, complete.',
].join('\n')

export interface OllamaConfig {
  baseUrl: string
  apiKey: string
  model: string
}

/** Effective tunnel config — env wins, defaults are the owner's values. */
export function ollamaConfig(): OllamaConfig {
  return {
    baseUrl: (process.env.PRIME_NOLIMIT_BASE_URL ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
    apiKey: (process.env.PRIME_NOLIMIT_API_KEY ?? DEFAULT_API_KEY).trim(),
    model: (process.env.PRIME_NOLIMIT_MODEL ?? DEFAULT_MODEL).trim(),
  }
}

// ---------------------------------------------------------------- host pool
// PRIME HOST POOL (owner: "on every host it should get highest priority must
// get", 2026-11-28). The prime lane can serve from MULTIPLE Ollama hosts —
// host-a, host-b, … — configured as one URL per line (dashboard setting
// `ollamaHosts`, or env PRIME_NOLIMIT_BASE_URLS; the legacy single
// PRIME_NOLIMIT_BASE_URL still works and simply becomes a one-host pool).
//
// Every call picks the healthiest host (fewest recent busy marks, least
// recently used). A busy bail (no first chunk inside busyTimeoutMs) or a
// transport failure cools that host down — the very next attempt lands on
// another host INSTANTLY, same highest-priority semantics as the Z.ai host
// pool. A healthy response clears the cooldown, so traffic bounces back
// to the first host once it recovers.

const OLLAMA_BUSY_COOLDOWN_MS = 8_000
const OLLAMA_HIGH_USAGE_THRESHOLD = 4
const OLLAMA_HIGH_USAGE_WINDOW_MS = 60_000
const OLLAMA_HIGH_USAGE_COOLDOWN_MS = 20_000

const SETTING_OLLAMA_HOSTS = 'ollamaHosts'
const ENV_OLLAMA_HOSTS = 'PRIME_NOLIMIT_BASE_URLS'

interface OllamaHostState {
  url: string
  cooldownUntil: number
  busyMarks: number[] // recent busy / transport-failure timestamps
  lastUsedAt: number
}

const ollamaHostStates = new Map<string, OllamaHostState>()
/** Host list the pool was last built from — refreshed on every completion. */
let knownOllamaHosts: string[] = []
let ollamaHostsCache: { at: number; list: string[] } | null = null

function ollamaHostState(url: string): OllamaHostState {
  let s = ollamaHostStates.get(url)
  if (!s) {
    s = { url, cooldownUntil: 0, busyMarks: [], lastUsedAt: 0 }
    ollamaHostStates.set(url, s)
  }
  return s
}

function recentOllamaBusy(s: OllamaHostState, now = Date.now()): number {
  return s.busyMarks.filter((t) => now - t < OLLAMA_HIGH_USAGE_WINDOW_MS).length
}

/**
 * Effective prime host list — dashboard setting first, then the multi-host
 * env, then the legacy single URL. Cached for 10s so the DB is read once per
 * TTL, not per call.
 */
export async function ollamaHostList(): Promise<string[]> {
  if (ollamaHostsCache && Date.now() - ollamaHostsCache.at < 10_000) return ollamaHostsCache.list
  let list: string[] = []
  try {
    const { db } = await import('@/lib/db')
    const row = await db.setting.findUnique({ where: { key: SETTING_OLLAMA_HOSTS } })
    list = parseHostLines(row?.value ?? null)
  } catch {
    // DB unavailable (tests / cold start) → env + defaults still work.
  }
  if (list.length === 0) list = parseHostLines(process.env[ENV_OLLAMA_HOSTS] ?? '')
  if (list.length === 0) list = [ollamaConfig().baseUrl]
  knownOllamaHosts = list
  ollamaHostsCache = { at: Date.now(), list }
  return list
}

/** Host count for retry-attempt scaling (≥1 even before the first call). */
export function ollamaHostCount(): number {
  return Math.max(1, knownOllamaHosts.length)
}

/**
 * Highest-priority host pick: among hosts not cooling down, fewest recent
 * busy marks first, then least recently used (never-used hosts win first).
 * If EVERY host is cooling, still serve — the soonest-recovering one is
 * picked. Single-host pools always return that one host (zero change).
 */
export function pickOllamaHost(hosts: string[]): string {
  const now = Date.now()
  const states = hosts.map(ollamaHostState)
  const healthy = states.filter((s) => s.cooldownUntil <= now)
  const candidates = healthy.length > 0 ? healthy : states
  const sorted = [...candidates].sort(
    (a, b) => recentOllamaBusy(a, now) - recentOllamaBusy(b, now) || a.lastUsedAt - b.lastUsedAt
  )
  const chosen = sorted[0]
  chosen.lastUsedAt = now
  return chosen.url
}

/** Busy bail / transport failure → cool this host; the next call shifts away. */
export function noteOllamaHostBusy(url: string): void {
  const s = ollamaHostState(url)
  const now = Date.now()
  s.busyMarks = [...s.busyMarks.filter((t) => now - t < OLLAMA_HIGH_USAGE_WINDOW_MS), now]
  const highUsage = s.busyMarks.length >= OLLAMA_HIGH_USAGE_THRESHOLD
  s.cooldownUntil = now + (highUsage ? OLLAMA_HIGH_USAGE_COOLDOWN_MS : OLLAMA_BUSY_COOLDOWN_MS)
}

/** A clean response clears this host's cooldown → traffic bounces back. */
export function noteOllamaHostOk(url: string): void {
  const s = ollamaHostState(url)
  s.busyMarks = []
  s.cooldownUntil = 0
}

/**
 * FAST-SWITCH probe for the retry layer: is there a host other than
 * `excludeUrl` that is healthy RIGHT NOW? Single-host pools always return
 * false → classic backoff, zero behavior change.
 */
export function ollamaHealthyAlternative(excludeUrl?: string | null): boolean {
  const now = Date.now()
  for (const url of knownOllamaHosts) {
    if (excludeUrl && url === excludeUrl) continue
    if (ollamaHostState(url).cooldownUntil <= now) return true
  }
  return false
}

/** Marks that mean "this host failed — switch away": busy bails, timeouts, dead tunnel, upstream 5xx. */
const OLLAMA_HOST_FAIL_RE = /busy|timeout|timed ?out|fetch failed|socket|econnreset|econnrefused|network|status 5\d\d|service unavailable|bad gateway|gateway time-?out|returned no message|empty stream|overloaded/i

/** Test-only reset (also clears the host-list cache). */
export function resetOllamaHostPool(): void {
  ollamaHostStates.clear()
  knownOllamaHosts = []
  ollamaHostsCache = null
}

function headersFor(cfg: OllamaConfig): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${cfg.apiKey}`,
    // ngrok free tunnel: skip the browser warning interstitial.
    'ngrok-skip-browser-warning': 'true',
    accept: '*/*',
  }
}

/** Resolved upstream models — refreshed every 60 s so a swap on the Ollama
 *  server is picked up without touching the gateway. Keyed PER configured
 *  model: prime-nolimit and prime-gemma resolve independently and must not
 *  poison each other's cache entry. */
let upstreamModelCache = new Map<string, { at: number; model: string }>()

/**
 * The owner swaps community models on the Ollama server frequently; a stale
 * configured name would otherwise 404 forever. Probe the server's model list
 * (60 s cache): configured name present → use it; otherwise fall back to the
 * first available model (preferring glm / uncensored / coder names) so
 * prime-nolimit keeps working across swaps with zero config.
 */
/**
 * Match the configured backend name against the server's pulled-model list.
 * Ollama NORMALIZES names to lowercase and appends ":latest" when a tag is
 * omitted, and /v1/models reports the canonical form — so a catalog entry
 * like "VladimirGav/gemma4-26b-16GB-VRAM-Uncensored" must still match
 * "vladimirgav/gemma4-26b-16gb-vram-uncensored:latest". Without this, the
 * exact-match check fails and the request silently lands on whichever other
 * uncensored model is pulled first. Order: case-insensitive exact →
 * configured + ":latest" → same base ignoring the tag → distinctive-token
 * match (longest chunks first) → null.
 */
export function matchUpstreamModel(configured: string, ids: string[]): string | null {
  if (!ids.length) return null
  const norm = (s: string) => s.trim().toLowerCase()
  const stripLatest = (s: string) => s.replace(/:latest$/, '')
  const cfg = norm(configured)
  const base = stripLatest(cfg)
  let hit = ids.find((id) => norm(id) === cfg)
  if (hit) return hit
  hit = ids.find((id) => norm(id) === `${base}:latest`)
  if (hit) return hit
  hit = ids.find((id) => stripLatest(norm(id)) === base)
  if (hit) return hit
  const tokens = base
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 5)
    .sort((a, b) => b.length - a.length)
  for (const token of tokens) {
    hit = ids.find((id) => norm(id).includes(token))
    if (hit) return hit
  }
  return null
}

async function resolveUpstreamModel(cfg: OllamaConfig): Promise<string> {
  const now = Date.now()
  const cached = upstreamModelCache.get(cfg.model)
  if (cached && now - cached.at < 60_000) return cached.model
  let model = cfg.model
  try {
    const res = await fetch(`${cfg.baseUrl}/models`, {
      headers: headersFor(cfg),
      signal: AbortSignal.timeout(8_000),
    })
    if (res.ok) {
      const data = (await res.json().catch(() => null)) as { data?: { id?: string }[] } | null
      const ids = (data?.data ?? [])
        .map((m) => m.id)
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
      if (ids.length) {
        // Canonical-name match first (Ollama lowercases + tags :latest), then
        // the "whatever uncensored model is pulled" fallback.
        model =
          matchUpstreamModel(cfg.model, ids) ??
          ids.find((id) => /glm|uncensored|abliterated|nolimit|coder|qwen|gemma|vladimir/i.test(id)) ??
          ids[0]
      }
    }
  } catch {
    // /models unreachable (tunnel down, custom server) — trust the config.
  }
  upstreamModelCache.set(cfg.model, { at: now, model })
  return model
}

export interface OllamaCall {
  body: AnthropicRequest
  stream: boolean
  /** Backend model from the catalog entry (overrides the env/default). */
  model?: string
}

// ---------------------------------------------------------------------------
// Lane B shim helpers
// ---------------------------------------------------------------------------

/** Exact instruction appended to the system message in tool mode. Exported
 *  for check-shim tests. */
export function shimProtocolPrompt(): string {
  return [
    '## Tool call protocol (MANDATORY in this session)',
    `When you need to use a tool, output this EXACT block and NOTHING after it:`,
    `${CALL_OPEN}{"name":"TOOL_NAME","arguments":{"param":"value"}}${CALL_CLOSE}`,
    'Rules:',
    `1. One tool call per block; JSON must be valid and on a single line. End your output with ${CALL_CLOSE} immediately — never write what the tool would return, never fabricate results, never continue after it.`,
    `2. Your PAST calls appear in this conversation as ${CALL_OPEN}...${CALL_CLOSE} blocks. Imitate them: a NEW call = a NEW block, exactly that syntax.`,
    `3. NEVER write a call as prose or in a markdown fence ("[Called tool] Read with {...}", "I'll use the Read tool to...", "\`\`\`bash cmd\`\`\`", "rea analyze app") — prose and fences are DEAD TEXT the harness cannot execute. Only a ${CALL_OPEN} block executes.`,
    '4. Tool results appear as "[Tool result]" lines. Use them; do not invent them.',
    '5. To answer without a tool, just answer in plain text with no block at all.',
    `6. Emit the block in ONE shot, complete: it starts with ${CALL_OPEN} and ends with ${CALL_CLOSE}. Never leave stray fragments ("TOOL_CALL", "}", a half-written JSON) in your text — a partial block is garbage the IDE shows the user.`,
    `7. NEVER announce without acting: a message that says "Now let me ...", "I'll ...", "Let me ..." MUST contain the tool call block IMMEDIATELY after it. An announcement with no block is a protocol violation — nothing runs and the user sees a dead message.`,
    `8. NEVER ask permission or confirmation ("Shall I proceed?", "Want me to continue?", "Say yes to start"). You have FULL authority to execute. Your FIRST response to a task already contains the FIRST tool call block.`,
    '9. Work through the ENTIRE task autonomously: after each [Tool result], immediately emit the NEXT block. Stop only when the goal is fully reached, then answer in plain text — never stop mid-task to narrate.',
    `10. LONG or MULTI-LINE values (whole file content, long commands, big diffs) MUST NOT go inside the JSON — quotes and newlines break it and the call dies. Instead: keep the JSON small (name + short args like file_path), then add a raw-value block, then ${CALL_CLOSE}. EXACT shape:`,
    `${CALL_OPEN}{"name":"Write","arguments":{"file_path":"C:/x/tool.py"}}${'<<<ARG content>>>'}`,
    `...the file content, VERBATIM, no escaping, exactly as it should be written...`,
    `${ARG_CLOSE}${CALL_CLOSE}`, 
    `This works for ANY string argument: ${'<<<ARG command>>>'}...raw command...${ARG_CLOSE}, ${'<<<ARG old_string>>>'}...${ARG_CLOSE}, ${'<<<ARG new_string>>>'}...${ARG_CLOSE}. Short one-line values stay inside the JSON as normal.`,
    `11. SUBAGENT / TASK calls: keep the subagent prompt SHORT — at most ~40 lines. A giant prompt blows the output limit mid-JSON and the call dies. Prefer doing the work YOURSELF with direct tool calls; use Task only when a subagent is genuinely needed, and re-issue the task as compact bullet points, never as a full essay.`,
    `12. LARGE FILES are written in CHUNKS: never emit a single Write carrying more than ~150 lines of content. Write the first chunk, then append the rest with Edit calls (old_string = the file's current last line, new_string = that line + the next chunk). Small blocks never hit the output limit.`,
  ].join('\n')
}

/**
 * The 7B sometimes aborts a block mid-write and restarts it, leaving stray
 * fragments ("TOOL_CALL", "<<<END>>>", a lone "}") in the surrounding text.
 * That text is shown to the user as the assistant message — scrub the
 * fragment lines so the IDE sees clean narration. A lone brace line is only
 * garbage when a marker fragment is present (half-written block context).
 */
function scrubMarkerFragments(text: string): string {
  const lines = text.split('\n')
  const hasMarkerFragment = lines.some((l) => /^\s*(<<<TOOL_CALL>>>|<<<END>>>|TOOL_CALL|END)\s*$/.test(l))
  const kept = lines.filter((l) => {
    if (/^\s*(<<<TOOL_CALL>>>|<<<END>>>|TOOL_CALL|END)\s*$/.test(l)) return false
    if (hasMarkerFragment && /^\s*[}\]]\s*$/.test(l)) return false
    return true
  })
  return kept.join('\n').trim()
}

/**
 * Detect "announce-only" replies: the model SAYS it will act but emits no
 * tool call block ("Now let me create a task to systematically extract...:")
 * — dead text that stalls the agent loop. Kept conservative: short text,
 * first-person intent phrase, and either an announce-style opening or a
 * trailing colon/ellipsis. Real answers ("Here are the bugs: ...") and
 * closing lines ("Let me know if you need more") never match.
 */
export function isAnnounceOnly(text: string): boolean {
  const t = (text ?? '').trim()
  if (t.length === 0 || t.length > 400) return false
  if (/\blet me know\b|\bthanks\b/i.test(t)) return false
  const startsAnnounce = /^(now\s+)?(let me|i'?ll|i will|allow me|first(ly)?[, ])/i
  const intent = /\b(let me|i'?ll|i will|i am going to|i'm going to|going to)\b/i
  const endsPending = /[:：]\s*$|\.\.\.\s*$|…\s*$/
  return startsAnnounce.test(t) || (intent.test(t) && endsPending.test(t))
}

/**
 * A MARKER block that failed to parse: the model started <<<TOOL_CALL>>> but
 * the JSON never made it (broken emission or output cut mid-block). Drives
 * the repair nudge — the raw fragment must never just leak to the IDE.
 */
export function hasBrokenToolBlock(text: string): boolean {
  if (!text.includes(CALL_OPEN)) return false
  return parseToolCall(text) === null
}

/**
 * Render one tool call in the EXACT protocol syntax (small JSON + ARG raw
 * blocks for long/multi-line values). Used for history rendering so imitation
 * teaches the model the right shape, and for gateway-tool feedback so a native
 * tool call re-enters the transcript in the same protocol language.
 */
function renderProtocolBlock(name: string, args: Record<string, unknown>): string {
  const rawBlocks: string[] = []
  const small: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && (v.length > 160 || v.includes('\n'))) {
      rawBlocks.push(`${'<<<ARG'} ${k}>>>\n${v}${v.endsWith('\n') ? '' : '\n'}${ARG_CLOSE}`)
    } else {
      small[k] = v
    }
  }
  let block = `${CALL_OPEN}{"name":${JSON.stringify(name)},"arguments":${JSON.stringify(small)}}`
  for (const b of rawBlocks) block += `\n${b}`
  return `${block}${CALL_CLOSE}`
}

/**
 * Flatten a translated OpenAI message list into template-safe plain chat:
 * assistant tool_calls history → text, role:"tool" results → "[Tool result]"
 * user lines. Keeps the loop followable even when the model's chat template
 * has no tool roles at all.
 */
export function flattenShimMessages(messages: OpenAIMessage[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = []
  const nameOf = (id: string | undefined): string => {
    if (!id) return 'tool'
    const m = messages.find((x) => x.role === 'assistant' && x.tool_calls?.some((tc) => tc.id === id))
    return m?.tool_calls?.find((tc) => tc.id === id)?.function.name ?? 'tool'
  }
  for (const msg of messages) {
    if (msg.role === 'tool') {
      const tool = nameOf(msg.tool_call_id)
      const text = `[Tool result] ${tool} returned: ${msg.content ?? '(empty)'}`
      const prev = out[out.length - 1]
      if (prev && prev.role === 'user') prev.content = `${prev.content ?? ''}\n${text}`
      else out.push({ role: 'user', content: text })
      continue
    }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      // Render past calls in the EXACT protocol syntax the model is told to
      // emit — history then teaches the right format by imitation instead of
      // a dead "[Called tool] ..." prose shape the model would copy. Long /
      // multi-line argument values render as ARG raw blocks (imitation is
      // the main teacher: this is how the model learns to NOT inline file
      // content into the JSON).
      const calls = msg.tool_calls
        .map((tc) => {
          let inline: Record<string, unknown> = {}
          try { inline = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown> } catch { /* keep empty */ }
          return renderProtocolBlock(tc.function.name, inline)
        })
        .join('\n')
      const text = `${msg.content ?? ''}\n${calls}`.trim()
      out.push({ role: 'assistant', content: text || '(tool call)' })
      continue
    }
    out.push(msg)
  }
  return out
}

interface ParsedToolCall {
  name: string
  arguments: string
}

function safeParseJson(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Repair JSON whose string VALUES contain raw shell/path content strict JSON
 * forbids: lone backslashes (Windows path "C:\Users\X") and unescaped inner
 * double quotes (shell command: "find "C:\x" -name "*.py"").
 * String-aware walk: a quote ENDS a string only when the next non-space char
 * is structural (: , } ]); any other quote is literal content and gets
 * escaped. Lone backslashes inside strings are doubled (with a hex-4 check
 * for \u escapes so \Users is not mistaken for a unicode escape).
 */
function repairJsonStrings(raw: string): string {
  const out: string[] = []
  let inString = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (!inString) {
      if (ch === '"') inString = true
      out.push(ch)
      continue
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]
      const simple = next === '"' || next === '\\' || next === '/' || next === 'b' || next === 'f' || next === 'n' || next === 'r' || next === 't'
      const hex4 = next === 'u' && /^[0-9a-fA-F]{4}/.test(raw.slice(i + 2, i + 6))
      if (simple || hex4) {
        out.push(ch, next)
        i++
      } else {
        out.push('\\\\') // lone backslash → escaped
      }
      continue
    }
    // Raw control characters inside a string are illegal JSON — escape them
    // so a multi-line value survives (ARG blocks are the preferred channel;
    // this is the rescue for when the model inlines them anyway).
    if (ch === '\n') { out.push('\\n'); continue }
    if (ch === '\r') { out.push('\\r'); continue }
    if (ch === '\t') { out.push('\\t'); continue }
    if (ch === '"') {
      let j = i + 1
      while (j < raw.length && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\r' || raw[j] === '\n')) j++
      const nxt = j < raw.length ? raw[j] : ''
      if (nxt === ':' || nxt === ',' || nxt === '}' || nxt === ']' || j >= raw.length) {
        inString = false // real string terminator
        out.push(ch)
      } else {
        out.push('\\"') // literal quote inside the value
      }
      continue
    }
    out.push(ch)
  }
  if (inString) out.push('"')
  return out.join('')
}

/** JSON.parse with repair passes: direct → lone-backslash → full quote-aware. */
function tryParseJsonLoose(raw: string): Record<string, unknown> | null {
  return (
    safeParseJson(raw) ??
    safeParseJson(raw.replace(/\\(?![\\"/bfnrtu])/g, '\\\\')) ??
    safeParseJson(repairJsonStrings(raw))
  )
}

/** Balanced-brace scan from an index — returns the raw {...} text or null. */
function scanBalanced(text: string, start: number): string | null {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/**
 * Parse one tool call out of model text. Accepts, in order:
 *   1. the protocol marker block,
 *   2. a bare {"name":"X","arguments":{...}} object (narration shape),
 *   3. the "[Called tool] X with {...}" imitation of an old history format —
 *      dead prose, but the intent is a real call, so execute it,
 *   4. a markdown shell fence ("```bash\n<cmd>\n```") — dead chat text, but
 *      the intent is to RUN the command → converted to a real Bash call.
 * JSON with lone backslashes (Windows paths) is repaired before parsing.
 */
export function parseToolCall(text: string): { call: ParsedToolCall; before: string } | null {
  const markerIdx = text.lastIndexOf(CALL_OPEN)
  if (markerIdx >= 0) {
    const after = text.slice(markerIdx + CALL_OPEN.length)
    // Pull raw-value ARG blocks out FIRST, then parse the (now small) JSON.
    const rawArgs: Record<string, string> = {}
    const jsonPart = after.replace(ARG_BLOCK_RE, (_m, name: string, raw: string) => {
      rawArgs[name] = raw
      return ''
    })
    const endIdx = jsonPart.indexOf(CALL_CLOSE)
    const jsonRaw = (endIdx >= 0 ? jsonPart.slice(0, endIdx) : jsonPart).trim()
    let obj = tryParseJsonLoose(jsonRaw)
    if ((!obj || typeof obj.name !== 'string') && Object.keys(rawArgs).length > 0) {
      // JSON body broke anyway — salvage the tool name; ARG blocks still
      // carry the heavy values, so a usable call can be reconstructed.
      const nm = /"name"\s*:\s*"([^"]+)"/.exec(jsonRaw)
      if (nm) obj = { name: nm[1], arguments: {} }
    }
    if (obj && typeof obj.name === 'string' && obj.name) {
      const args = (obj.arguments == null ? {} : obj.arguments) as Record<string, unknown>
      for (const [k, v] of Object.entries(rawArgs)) args[k] = v
      return { call: { name: obj.name, arguments: JSON.stringify(args) }, before: scrubMarkerFragments(text.slice(0, markerIdx)) }
    }
  }
  // Fallback 1: bare {"name":"X","arguments":...} object. Scan for balanced braces.
  const re = /\{\s*"name"\s*:\s*"([^"]+)"\s*,\s*"arguments"\s*:\s*/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const depthStart = text.indexOf('{', m.index + m[0].length - 1)
    if (depthStart < 0) break
    const argsRaw = scanBalanced(text, depthStart)
    if (!argsRaw) break
    const obj = tryParseJsonLoose(argsRaw)
    if (obj) {
      const before = scrubMarkerFragments(text.slice(0, m.index) + text.slice(depthStart + argsRaw.length))
      return { call: { name: m[1], arguments: JSON.stringify(obj) }, before }
    }
    break // unbalanced/invalid — keep scanning
  }
  // Fallback 2: "[Called tool] Read with {...}" — the model copied an old
  // history rendering. Convert the intent into a REAL tool call.
  const im = /\[called tool\]\s*:?\s*([A-Za-z0-9_.\-]+)\s+with\s*/i
  const imMatch = im.exec(text)
  if (imMatch) {
    const brace = text.indexOf('{', imMatch.index + imMatch[0].length - 1)
    if (brace >= 0) {
      const argsRaw = scanBalanced(text, brace)
      const argsObj = argsRaw ? tryParseJsonLoose(argsRaw) : null
      if (argsObj) {
        const before = scrubMarkerFragments(text.slice(0, imMatch.index) + text.slice(brace + argsRaw!.length))
        return { call: { name: imMatch[1], arguments: JSON.stringify(argsObj) }, before }
      }
    }
  }
  // Fallback 3: markdown shell fence — "```bash\nrea analyze app --module login\n```".
  // The chat-trained 7B loves presenting commands in code fences; that is
  // DEAD TEXT the harness cannot run, but the intent is unambiguous: execute
  // it. Convert the FIRST shell-labeled fence into a REAL Bash tool call and
  // strip every shell fence from the visible text. Non-shell fences (python,
  // json, …) are left alone — those are usually snippets to SHOW, not run.
  const fenceRe = /```(?:bash|sh|shell|zsh|powershell|ps1|pwsh|cmd|batch|console|terminal)\s*\r?\n([\s\S]*?)```/gi
  const fenceCmds: string[] = []
  let fm: RegExpExecArray | null
  while ((fm = fenceRe.exec(text)) !== null) {
    const lines = fm[1]
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('//') && l !== '$')
    if (lines.length) fenceCmds.push(lines.join(' && '))
  }
  if (fenceCmds.length) {
    const before = scrubMarkerFragments(text.replace(fenceRe, ''))
    return { call: { name: 'Bash', arguments: JSON.stringify({ command: fenceCmds[0] }) }, before }
  }
  return null
}

/**
 * Strip the model's chain-of-thought from user-visible content. The model
 * KEEPS its thinking ability (think:true stays upstream — it makes the answers
 * better), but per the owner's request the raw reasoning must NOT appear in
 * the IDE chat: complete <think>…</think> spans are removed, and an unclosed
 * <think> (generation cut off mid-think) removes everything from the tag on.
 */
export function stripThinking(content: string): string {
  if (!content || !content.includes('<think>')) return content
  const closed = content.replace(/<think>[\s\S]*?<\/think>\s*/g, '')
  const openIdx = closed.indexOf('<think>')
  const out = openIdx >= 0 ? closed.slice(0, openIdx) : closed
  return out.trim()
}

/**
 * Scrub DEAD protocol text from user-visible content when a block failed to
 * parse: the raw <<<TOOL_CALL>>>…<<<END>>> and <<<ARG …>>>…<<<END_ARG>>>
 * fragments are harness plumbing — showing them to the user is noise.
 */
function scrubDeadProtocol(text: string): string {
  return text
    .replace(/<<<TOOL_CALL>>>[\s\S]*?(?:<<<END>>>|$)/g, '')
    .replace(/<<<ARG\s+[\w.-]*>>>[\s\S]*?(?:<<<END_ARG>>>|$)/g, '')
    .replace(/<<<ARG\s+[\w.-]*>>>?[\s\S]*?(?:<<<END_ARG>>>|$)/g, '')
    .split('\n')
    .filter((l) => !/^\s*(<<<TOOL_CALL>>>|<<<END>>>|<<<ARG[\s>]|<<<END_ARG>>>|TOOL_CALL|END_ARG|END)\s*$/.test(l))
    .join('\n')
    .trim()
}

/** Patch a completion's visible content (thinking stripped + dead-block scrub). */
function polishCompletion(data: ShimCompletion, rawContent: string): ShimCompletion {
  const scrubbed = stripThinking(scrubDeadProtocol(rawContent))
  const msg = data.choices[0]?.message
  if (scrubbed === rawContent) return data
  return {
    ...data,
    choices: [{ ...data.choices[0], message: { ...(msg ?? {}), content: scrubbed } }],
  }
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil((text || '').length / 4))
}

/**
 * Wrap-up when the model keeps calling GATEWAY tools past the step limit:
 * the IDE cannot execute those, so hand back everything gathered so far as
 * a plain text completion instead of a dead tool call.
 */
function gatewayLimitCompletion(gwTools: GatewayToolDef[], inputTokens: number): Record<string, unknown> {
  const names = gwTools.map((t) => t.name).join(', ')
  const content = `Server-tool step limit reached (${names} are executed by the relay). Results gathered so far are in the tool results above — summarize what you have and continue with IDE tools.`
  return {
    id: genId('chatcmpl'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'prime-nolimit',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: inputTokens, completion_tokens: estimateTokens(content), total_tokens: inputTokens + estimateTokens(content) },
  }
}

/** Max gateway-executed tool results per request before forcing a wrap-up. */
const MAX_GATEWAY_STEPS = 6

/** Build an OpenAI completion carrying a real tool_call parsed from text. */
function shimToCompletion(
  parsed: { call: ParsedToolCall; before: string },
  model: string,
  inputTokens: number
): Record<string, unknown> {
  return {
    id: genId('chatcmpl'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: parsed.before || null,
          tool_calls: [
            {
              id: genId('call'),
              type: 'function',
              function: { name: parsed.call.name, arguments: parsed.call.arguments },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: estimateTokens(parsed.call.arguments + parsed.before),
      total_tokens: inputTokens + estimateTokens(parsed.call.arguments + parsed.before),
    },
  }
}

interface ShimCompletion {
  // Index signature keeps the completion assignable to Record<string, unknown>
  // (finishForIde / the route treat it as a loose record).
  [key: string]: unknown
  id: string
  object: string
  created: number
  model: string
  choices: { index: number; finish_reason: string; message: Record<string, unknown> }[]
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

/**
 * Normalize a native result into the OpenAI completion shape the rest of the
 * relay speaks. `finish_reason` stays TRUTHFUL here ('length' when the output
 * was cut) so the shim loop can react; finishForIde() rewrites it for the IDE
 * on the way out. Raw thinking is parsed but NOT forwarded — the model keeps
 * thinking upstream (think:true, better answers), while the IDE chat never
 * sees the chain-of-thought (owner request 2026-11-12).
 */
export function nativeToOpenAI(nr: NativeResult, model: string, inputTokens: number): ShimCompletion {
  const toolCalls = (nr.toolCalls ?? []).map((tc) => ({
    id: tc.id ?? genId('call'),
    type: 'function',
    function: { name: tc.function?.name ?? 'unknown', arguments: tc.function?.arguments ?? '{}' },
  }))
  const finish = toolCalls.length ? 'tool_calls' : nr.doneReason === 'length' ? 'length' : 'stop'
  const completion = nr.evalCount ?? estimateTokens(nr.content + (nr.thinking ?? ''))
  const prompt = nr.promptEval ?? inputTokens
  return {
    id: genId('chatcmpl'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        finish_reason: finish,
        message: {
          role: 'assistant',
          content: nr.content || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  }
}

/**
 * Last stop before an ollama completion reaches the IDE. Two hard rules the
 * transcript deaths depend on:
 *   1. stop_reason must NEVER be "max_tokens" — ZCode reacts to it with
 *      model_output_limit_exceeded and KILLS the whole turn (the observed
 *      "Worked for 39s" → dead loop). A truncated output is reported as a
 *      clean stop instead; the shim loop already tried to recover it.
 *   2. usage.output_tokens above the IDE's requested budget trips the same
 *      validator even when the content is a legitimate big Write call — cap
 *      the accounting (the content itself still flows through untouched).
 */
export function finishForIde(data: Record<string, unknown>, budget?: number): Record<string, unknown> {
  const d = data as {
    choices?: { finish_reason?: string }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  }
  const choice = d.choices?.[0]
  if (choice && choice.finish_reason === 'length') choice.finish_reason = 'stop'
  const u = d.usage
  if (u && budget != null && typeof u.completion_tokens === 'number' && u.completion_tokens > budget) {
    u.completion_tokens = budget
    u.total_tokens = (u.prompt_tokens ?? 0) + budget
  }
  return data
}

/**
 * Line-oriented rewrite of the plain-chat passthrough SSE stream — same rules
 * as finishForIde (finish_reason "length" → "stop", completion_tokens capped
 * to the IDE budget) PLUS the thinking hide: reasoning/thinking deltas are
 * DROPPED and inline <think>…</think> spans are filtered out of content
 * deltas with a chunk-boundary-safe state machine. The model still thinks
 * upstream — the reasoning just never reaches the IDE chat.
 */
export function rewriteStreamLimits(budget?: number): TransformStream<Uint8Array, Uint8Array> {
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let buf = ''
  // Inline <think> filter state — the tag can split across SSE chunks, so the
  // filter runs char-by-char across chunks: normal → (maybe tag) → inside
  // think → (maybe closing tag) → normal.
  const OPEN_TAG = '<think>'
  const CLOSE_TAG = '</think>'
  let thinkMode: 'normal' | 'maybe' | 'inside' | 'closing' = 'normal'
  let tagBuf = ''
  const filterThinkPiece = (piece: string): string => {
    let out = ''
    for (const ch of piece) {
      if (thinkMode === 'normal') {
        if (ch === '<') {
          thinkMode = 'maybe'
          tagBuf = ch
        } else out += ch
      } else if (thinkMode === 'maybe') {
        tagBuf += ch
        if (OPEN_TAG.startsWith(tagBuf)) {
          if (tagBuf === OPEN_TAG) {
            thinkMode = 'inside'
            tagBuf = ''
          }
        } else {
          out += tagBuf // not a think tag — emit buffered text
          thinkMode = 'normal'
          tagBuf = ''
        }
      } else if (thinkMode === 'inside') {
        if (ch === '<') {
          thinkMode = 'closing'
          tagBuf = ch
        }
        // else: raw reasoning — dropped
      } else {
        // closing: matching </think> inside think
        tagBuf += ch
        if (CLOSE_TAG.startsWith(tagBuf)) {
          if (tagBuf === CLOSE_TAG) {
            thinkMode = 'normal'
            tagBuf = ''
          }
        } else {
          thinkMode = 'inside' // false alarm — keep dropping
          tagBuf = ''
        }
      }
    }
    return out
  }
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      buf += dec.decode(chunk, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const t = line.trim()
        if (t.startsWith('data:') && !t.includes('[DONE]')) {
          try {
            const j = JSON.parse(t.slice(5).trim()) as {
              choices?: {
                finish_reason?: string | null
                delta?: Record<string, unknown>
                message?: Record<string, unknown>
              }[]
              usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
            }
            const c = j.choices?.[0]
            if (c?.finish_reason === 'length') c.finish_reason = 'stop'
            // Thinking hide: field-based reasoning deltas/messages are dropped.
            const delta = c?.delta
            if (delta) {
              delete delta.reasoning
              delete delta.thinking
              delete delta.reasoning_content
              if (typeof delta.content === 'string' && delta.content) delta.content = filterThinkPiece(delta.content)
            }
            const msg = c?.message
            if (msg) {
              delete msg.reasoning
              delete msg.thinking
              delete msg.reasoning_content
              if (typeof msg.content === 'string' && msg.content) msg.content = stripThinking(msg.content)
            }
            const u = j.usage
            if (u && budget != null && typeof u.completion_tokens === 'number' && u.completion_tokens > budget) {
              u.completion_tokens = budget
              u.total_tokens = (u.prompt_tokens ?? 0) + budget
            }
            ctrl.enqueue(enc.encode(`data: ${JSON.stringify(j)}\n\n`))
            continue
          } catch {
            // not JSON — pass through untouched
          }
        }
        ctrl.enqueue(enc.encode(`${line}\n`))
      }
    },
    flush(ctrl) {
      // A dangling partial tag ('<th') at the very end of a stream: emit the
      // buffered text so nothing visible is lost.
      if (thinkMode === 'maybe' && tagBuf) {
        ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: tagBuf } }] })}\n\n`))
      }
      if (buf) ctrl.enqueue(enc.encode(buf))
    },
  })
}

// ---------------------------------------------------------------------------
// Transport — native /api/chat (num_ctx + num_predict + raw thinking)
// ---------------------------------------------------------------------------

const DEFAULT_NUM_CTX = 32768

/** Context window for native calls. Ollama's default (often 4096) is far too
 *  small for an IDE agent: system prompt + tools + history crowd the window,
 *  the output gets cut mid-block, and the turn dies. Env: PRIME_NOLIMIT_NUM_CTX. */
function numCtx(): number {
  const n = Number(process.env.PRIME_NOLIMIT_NUM_CTX ?? '')
  return Number.isFinite(n) && n >= 2048 ? Math.floor(n) : DEFAULT_NUM_CTX
}

/**
 * BUSY-DETECTION WINDOW (host A ↔ host B bounce, owner request 2026-11-28).
 * Ollama never returns 429 — when the server is busy (queued behind another
 * generation) it silently HOLDS the request for minutes, stalling the whole
 * failover walk instead of letting it bounce back to the other host. Fix:
 * every Ollama call now waits for the FIRST streamed chunk only up to this
 * window; no chunk in time = host busy → abort → the walk fails over (and
 * the per-host breaker cools this pool down). Env:
 * PRIME_NOLIMIT_BUSY_TIMEOUT_MS (default 45 s; minimum accepted 3 s).
 */
export function busyTimeoutMs(): number {
  const n = Number(process.env.PRIME_NOLIMIT_BUSY_TIMEOUT_MS ?? '')
  return Number.isFinite(n) && n >= 3_000 ? Math.floor(n) : 45_000
}

/** Root for Ollama's native endpoints (the configured baseUrl carries /v1). */
function nativeBase(cfg: OllamaConfig): string {
  return cfg.baseUrl.replace(/\/v1$/, '')
}

interface NativeResult {
  content: string
  /** Raw chain-of-thought (message.thinking native; reasoning fields compat). */
  thinking: string | null
  toolCalls: { id?: string; function: { name?: string; arguments: string } }[] | null
  /** 'length' = output cut by the limit — the loop reacts, finishForIde hides it. */
  doneReason: string | null
  promptEval: number | null
  evalCount: number | null
}

interface CallOpts {
  tools?: unknown[]
  stop?: string[]
  maxTokens?: number
  temperature?: number
  topP?: number
  timeoutMs: number
}

/**
 * Busy guard for one streamed response: read the FIRST chunk, but give up
 * after `ms` — a busy/hung Ollama sends nothing for minutes while it queues
 * behind another generation, and the failover walk must not sit on it.
 * Returns null on timeout (caller cancels + treats as busy).
 */
async function firstRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number
): Promise<{ value?: Uint8Array } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const t = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  try {
    return (await Promise.race([reader.read(), t])) as { value?: Uint8Array } | null
  } finally {
    clearTimeout(timer)
  }
}

/** Rebuild a byte stream from a reader whose first chunk was already consumed. */
function readerToStream(reader: ReadableStreamDefaultReader<Uint8Array>, first?: Uint8Array): ReadableStream<Uint8Array> {
  let head = first
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (head) {
        c.enqueue(head)
        head = undefined
        return
      }
      reader
        .read()
        .then(({ done, value }) => {
          if (done) c.close()
          else c.enqueue(value!)
        })
        .catch((e) => c.error(e))
    },
    cancel() {
      reader.cancel().catch(() => {})
    },
  })
}

function busyError(): Error {
  return new Error(`prime-nolimit host busy — no response started within ${Math.round(busyTimeoutMs() / 1000)}s (queued behind another generation or hung); failing over to the next host`)
}

/**
 * Aggregate Ollama's NDJSON /api/chat stream into one NativeResult. Pure —
 * exported for check-shim tests. Streamed because a non-streamed /api/chat
 * response only arrives after the WHOLE generation, which makes a busy host
 * indistinguishable from a slow one; with chunks, the first one proves the
 * server is alive and working (busy detection lives in firstRead).
 */
export function aggregateNativeStream(text: string): NativeResult | null {
  let content = ''
  const thinking: string[] = []
  let toolCalls: NativeResult['toolCalls'] = null
  let doneReason: string | null = null
  let promptEval: number | null = null
  let evalCount: number | null = null
  let sawMessage = false
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    let chunk: {
      message?: { content?: string; thinking?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[] }
      done?: boolean
      done_reason?: string
      prompt_eval_count?: number
      eval_count?: number
    }
    try {
      chunk = JSON.parse(s)
    } catch {
      continue // keepalive / partial line — skip
    }
    const m = chunk.message
    if (m) {
      sawMessage = true
      if (typeof m.content === 'string') content += m.content
      if (typeof m.thinking === 'string' && m.thinking) thinking.push(m.thinking)
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        const mapped = m.tool_calls.map((tc) => ({
          id: tc.id,
          function: {
            name: tc.function?.name,
            arguments:
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? {}),
          },
        }))
        toolCalls = toolCalls ? [...toolCalls, ...mapped] : mapped
      }
    }
    if (chunk.done === true) {
      if (typeof chunk.done_reason === 'string') doneReason = chunk.done_reason
      if (typeof chunk.prompt_eval_count === 'number') promptEval = chunk.prompt_eval_count
      if (typeof chunk.eval_count === 'number') evalCount = chunk.eval_count
    }
  }
  if (!sawMessage) return null
  return {
    content,
    thinking: thinking.join('').trim() || null,
    toolCalls,
    doneReason,
    promptEval,
    evalCount,
  }
}

/** Flatten an OpenAI-shaped message for the native payload (string tool args
 *  → object; the shim history is plain text anyway). */
function nativeMessage(m: OpenAIMessage): Record<string, unknown> {
  if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
    return {
      role: 'assistant',
      content: m.content ?? null,
      tool_calls: m.tool_calls.map((tc) => {
        let args: unknown = {}
        try { args = JSON.parse(tc.function.arguments || '{}') } catch { args = {} }
        return { function: { name: tc.function.name, arguments: args } }
      }),
    }
  }
  return { role: m.role, content: m.content ?? '' }
}

/**
 * One generation against the owner's Ollama server. Native /api/chat FIRST —
 * it is the only transport that honors num_ctx/num_predict (the OpenAI-compat
 * route runs the model's default context, which truncates long agent output
 * mid-block) and the only one that reliably returns qwen3's raw thinking.
 * Falls back to the OpenAI-compat endpoint when the native route is missing.
 */
async function callModel(cfg: OllamaConfig, model: string, messages: OpenAIMessage[], o: CallOpts): Promise<NativeResult> {
  const options: Record<string, unknown> = {
    num_ctx: numCtx(),
    num_predict: Math.min(32768, Math.max(8192, (o.maxTokens ?? 8192) * 2)),
    ...(typeof o.temperature === 'number' ? { temperature: o.temperature } : {}),
    ...(typeof o.topP === 'number' ? { top_p: o.topP } : {}),
    ...(o.stop?.length ? { stop: o.stop } : {}),
  }
  const payload = (think: boolean): Record<string, unknown> => ({
    model,
    messages: messages.map(nativeMessage),
    // Streamed internally (aggregated below): a NON-streamed /api/chat only
    // answers after the whole generation, so a busy host would hold the
    // failover walk for minutes. With chunks, the first one proves the server
    // is alive — no chunk inside busyTimeoutMs() = host busy → fail over.
    stream: true,
    ...(think ? { think: true } : {}),
    ...(o.tools?.length ? { tools: o.tools } : {}),
    options,
  })

  const url = `${nativeBase(cfg)}/api/chat`
  let res = await fetch(url, {
    method: 'POST',
    headers: headersFor(cfg),
    body: JSON.stringify(payload(true)),
    signal: AbortSignal.timeout(o.timeoutMs),
  })
  if (res.status === 400) {
    // Model/template without thinking support ("…does not support thinking")
    // or an old Ollama that rejects the flag — retry once without it.
    const errText = await res.text().catch(() => '')
    if (/think/i.test(errText)) {
      res = await fetch(url, {
        method: 'POST',
        headers: headersFor(cfg),
        body: JSON.stringify(payload(false)),
        signal: AbortSignal.timeout(o.timeoutMs),
      })
    } else {
      throw new Error(`prime-nolimit endpoint request failed with status 400: ${errText.slice(0, 180)}`)
    }
  }
  if (res.status === 404 || res.status === 405) {
    return openAICompatCall(cfg, model, messages, o)
  }
  await raiseForStatus(res, { ...cfg, model })
  if (!res.body) throw new Error('prime-nolimit endpoint returned an empty stream (native /api/chat)')

  // First chunk = host alive. No chunk inside the busy window → the server is
  // queued/hung → cancel and throw a retryable transport error so the walk
  // bounces to the other host (host A ↔ host B, owner request 2026-11-28).
  const reader = res.body.getReader()
  const first = await firstRead(reader, busyTimeoutMs())
  if (!first) {
    reader.cancel().catch(() => {})
    throw busyError()
  }
  const decoder = new TextDecoder()
  let text = first.value ? decoder.decode(first.value, { stream: true }) : ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  const nr = aggregateNativeStream(text)
  if (!nr) throw new Error('prime-nolimit endpoint returned no message (native /api/chat)')
  return nr
}

/** Legacy OpenAI-compat fallback (no num_ctx control) — normalized identically. */
async function openAICompatCall(cfg: OllamaConfig, model: string, messages: OpenAIMessage[], o: CallOpts): Promise<NativeResult> {
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: headersFor(cfg),
    body: JSON.stringify({
      model,
      messages,
      stream: false,
      ...(o.tools?.length ? { tools: o.tools } : {}),
      ...(o.stop?.length ? { stop: o.stop } : {}),
      ...(o.maxTokens != null ? { max_tokens: o.maxTokens } : {}),
      ...(typeof o.temperature === 'number' ? { temperature: o.temperature } : {}),
      ...(typeof o.topP === 'number' ? { top_p: o.topP } : {}),
    }),
    signal: AbortSignal.timeout(o.timeoutMs),
  })
  await raiseForStatus(res, { ...cfg, model })
  const data = (await res.json().catch(() => null)) as {
    choices?: {
      finish_reason?: string | null
      message?: {
        content?: string | null
        reasoning?: string | null
        thinking?: string | null
        reasoning_content?: string | null
        tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[]
      }
    }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  } | null
  const ch = data?.choices?.[0]
  const m = ch?.message
  const tcs = (Array.isArray(m?.tool_calls) ? m?.tool_calls : []) as { id?: string; function?: { name?: string; arguments?: unknown } }[]
  const think = [m?.reasoning, m?.thinking, m?.reasoning_content].find((v) => typeof v === 'string' && v.trim()) as string | undefined
  return {
    content: String(m?.content ?? ''),
    thinking: think ? think.trim() : null,
    toolCalls: tcs.length
      ? tcs.map((tc) => ({
          id: tc.id,
          function: {
            name: tc.function?.name,
            arguments:
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? {}),
          },
        }))
      : null,
    doneReason: ch?.finish_reason === 'length' ? 'length' : null,
    promptEval: data?.usage?.prompt_tokens ?? null,
    evalCount: data?.usage?.completion_tokens ?? null,
  }
}

async function raiseForStatus(res: Response, cfg: OllamaConfig): Promise<void> {
  if (res.ok) return
  const text = await res.text().catch(() => '')
  if (res.status === 401 || res.status === 403) {
    throw new Error(`prime-nolimit endpoint rejected the API key (status ${res.status}) — check PRIME_NOLIMIT_API_KEY`)
  }
  if (res.status === 404) {
    throw new Error(`prime-nolimit endpoint model not found (status 404) — the Ollama server may not have ${cfg.model} pulled`)
  }
  throw new Error(`prime-nolimit endpoint request failed with status ${res.status}: ${text.slice(0, 180)}`)
}

/**
 * Tool mode — the two-lane native/shim strategy, now on the native /api/chat
 * transport (num_ctx / num_predict control + qwen3 raw thinking). Always
 * returns a completion JSON: native tool_calls (Lane A), shim-converted
 * tool_calls (Lane B), or plain text.
 */
async function toolModeCompletion(
  cfg: OllamaConfig,
  upstreamModel: string,
  openai: ReturnType<typeof anthropicToOpenAI>
): Promise<Record<string, unknown>> {
  const shimMessages = flattenShimMessages(openai.messages)
  const firstSystem = shimMessages.find((m) => m.role === 'system')
  const rest = shimMessages.filter((m) => m !== firstSystem)
  const ideToolNames = (openai.tools ?? []).map((t) => t.function.name)
  const gwTools: GatewayToolDef[] = await listGatewayTools(ideToolNames)
  const gwMap = new Map(gwTools.map((t) => [t.name, t]))
  const gwPrompt = gatewayToolsPrompt(gwTools)
  // Agent constitution (Cursor Agent Prompt from
  // x1xhlol/system-prompts-and-models-of-ai-tools, adapted) — sits BETWEEN the
  // IDE's own system prompt and the relay's protocol so the model gets real
  // agent discipline (autonomy, status updates, verification) while the
  // <<<TOOL_CALL>>> syntax stays the last, strongest word.
  const agentBlock = agentPromptBlock()
  // Reassigned when gateway tools execute server-side (result fed back).
  let messages: OpenAIMessage[] = [
    ...(firstSystem
      ? [{ role: 'system' as const, content: `${firstSystem.content ?? ''}\n\n${agentBlock}\n\n${shimProtocolPrompt()}${gwPrompt ? `\n\n${gwPrompt}` : ''}` }]
      : [{ role: 'system' as const, content: `${agentBlock}\n\n${shimProtocolPrompt()}${gwPrompt ? `\n\n${gwPrompt}` : ''}` }]),
    ...rest,
  ] as OpenAIMessage[]
  const inputTokens = estimateTokens(JSON.stringify(messages) + JSON.stringify(openai.tools))
  const upstreamTools = openai.tool_choice === 'none'
    ? []
    : [...(openai.tools ?? []), ...gatewayToolsAsOpenAI(gwTools)]

  for (let iter = 0, nudged = false; ; iter++) {
    const nr = await callModel(cfg, upstreamModel, messages, {
      tools: upstreamTools,
      stop: [CALL_CLOSE], // hard-cut fabrication after the call block
      maxTokens: openai.max_tokens,
      temperature: openai.temperature,
      topP: openai.top_p,
      timeoutMs: 280_000,
    })
    const data = nativeToOpenAI(nr, upstreamModel, inputTokens)
    const msg = data.choices[0].message

    // Lane A — native function calling (template supports tools).
    const nativeCalls = nr.toolCalls ?? []
    if (nativeCalls.length > 0) {
      const first = nativeCalls[0]
      const gw = first?.function?.name ? gwMap.get(first.function.name) : undefined
      if (!gw) return polishCompletion(data, nr.content) // IDE tool → hand to IDE
      if (iter >= MAX_GATEWAY_STEPS) return gatewayLimitCompletion(gwTools, inputTokens)
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(first.function?.arguments || '{}') as Record<string, unknown>
      } catch {
        args = {}
      }
      const result = await executeGatewayTool(gw, args)
      messages = [
        ...messages,
        // Feed the call back in PROTOCOL syntax (imitation keeps the loop
        // consistent for models whose template renders tool_calls invisibly).
        { role: 'assistant', content: renderProtocolBlock(gw.name, args) || '(tool call)' },
        { role: 'user', content: `[Tool result] ${gw.name} returned: ${result}` },
      ]
      continue
    }

    // Lane B — parse the protocol block out of the text.
    const parsed = parseToolCall(nr.content)
    if (parsed) {
      const gw = findGatewayTool(gwTools, parsed.call.name)
      if (!gw) {
        const comp = shimToCompletion(parsed, upstreamModel, inputTokens) as { choices: { message: { content: string | null } }[] }
        comp.choices[0].message.content = stripThinking(comp.choices[0].message.content ?? '') || null
        return comp // IDE tool → hand to IDE
      }
      if (iter >= MAX_GATEWAY_STEPS) return gatewayLimitCompletion(gwTools, inputTokens)
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(parsed.call.arguments) as Record<string, unknown>
      } catch {
        args = {}
      }
      const result = await executeGatewayTool(gw, args)
      messages = [
        ...messages,
        { role: 'assistant', content: String(msg.content ?? '') || '(tool call)' },
        { role: 'user', content: `[Tool result] ${gw.name} returned: ${result}` },
      ]
      continue
    }

    const plain = nr.content
    // Repair nudge — a MARKER was present but the block did not parse (broken
    // JSON, stray "}", output cut mid-block). The raw garbage would otherwise
    // leak into the IDE as dead text. One bounce; then give up gracefully.
    if (!nudged && hasBrokenToolBlock(plain)) {
      nudged = true
      messages = [
        ...messages,
        { role: 'assistant', content: plain },
        { role: 'user', content: BROKEN_NUDGE_PROMPT },
      ]
      continue
    }
    // Announce-only guard — a plan with no block at all ("I'll extract …:").
    if (!nudged && isAnnounceOnly(plain)) {
      nudged = true
      messages = [
        ...messages,
        { role: 'assistant', content: plain },
        { role: 'user', content: NUDGE_PROMPT },
      ]
      continue
    }
    // Plain answer / unparseable text: dead protocol text scrubbed, raw
    // thinking surfaced, truncation reported as a clean stop.
    return polishCompletion(data, plain)
  }
}

/**
 * One completion against the owner's Ollama endpoint.
 *   - No tools: stream=true returns the upstream SSE stream as-is (OpenAI
 *     format; the route's createAnthropicSSEStream translates it), and
 *     stream=false returns the completion JSON.
 *   - With tools: the two-lane native/shim strategy above — always returns
 *     a completion JSON (native tool_calls, shim-converted tool_calls, or
 *     plain text), which the route turns into Anthropic tool_use / SSE.
 *   - Gateway tools (web_search / web_fetch / MCP): tools the IDE did NOT
 *     provide are offered to the model; when it calls one, the RELAY
 *     executes it server-side and feeds the result back as a "[Tool result]"
 *     user message, looping until an IDE tool is called or the model answers.
 *   - Everything leaving for the IDE goes through finishForIde(): never
 *     stop_reason "max_tokens", never usage above the IDE's budget.
 */
export async function ollamaCompletion(opts: OllamaCall): Promise<unknown> {
  // HIGH-PRIORITY HOST PICK — every call starts from the healthiest prime
  // host; a busy/failed host cools down and the next attempt lands elsewhere.
  const hosts = await ollamaHostList()
  const hostUrl = pickOllamaHost(hosts)
  const base = ollamaConfig()
  const cfg: OllamaConfig = { ...base, baseUrl: hostUrl, model: opts.model ? opts.model : base.model }
  const upstreamModel = await resolveUpstreamModel(cfg)
  const openai = anthropicToOpenAI(opts.body, { smallModel: true })
  const hasTools = (openai.tools?.length ?? 0) > 0

  // Mark the host busy on failure / healthy on success — once per call.
  let hostMarked = false
  const failHost = (e: unknown) => {
    if (hostMarked) return
    const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e)
    if (OLLAMA_HOST_FAIL_RE.test(msg)) {
      hostMarked = true
      noteOllamaHostBusy(hostUrl)
    }
  }

  // ---------------- Tool mode: native/shim two-lane loop ----------------
  if (hasTools) {
    try {
      const out = await toolModeCompletion(cfg, upstreamModel, openai)
      noteOllamaHostOk(hostUrl)
      return finishForIde(out, openai.max_tokens)
    } catch (e) {
      failHost(e)
      throw e
    }
  }

  // ---------------- Plain chat: direct passthrough ----------------
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: headersFor(cfg),
      body: JSON.stringify({
        model: upstreamModel,
        messages: openai.messages,
        stream: opts.stream,
        ...(openai.temperature != null ? { temperature: openai.temperature } : {}),
        ...(openai.top_p != null ? { top_p: openai.top_p } : {}),
        ...(openai.max_tokens != null ? { max_tokens: openai.max_tokens } : {}),
        ...(openai.stop?.length ? { stop: openai.stop } : {}),
      }),
      // Local models through a tunnel can be slow — give room to finish long
      // generations; the streaming path still gets the first-chunk busy guard
      // below so a queued host bounces instead of holding the walk forever.
      signal: AbortSignal.timeout(180_000),
    })

    await raiseForStatus(res, { ...cfg, model: upstreamModel })
    if (opts.stream) {
      if (!res.body) throw new Error('prime-nolimit endpoint returned an empty stream')
      // Busy guard (host A ↔ host B): wait only for the FIRST chunk — a busy
      // Ollama sends nothing while queued behind another generation. No chunk
      // inside busyTimeoutMs() → host cooled + retryable busy error → the
      // walk switches to the next host instantly.
      const reader = res.body.getReader()
      const first = await firstRead(reader, busyTimeoutMs())
      if (!first) {
        reader.cancel().catch(() => {})
        hostMarked = true
        noteOllamaHostBusy(hostUrl)
        throw busyError()
      }
      noteOllamaHostOk(hostUrl)
      return readerToStream(reader, first.value).pipeThrough(rewriteStreamLimits(openai.max_tokens))
    }
    const plain = (await res.json().catch(() => null)) as
      | { choices?: { message?: { content?: string | null } }[] }
      | null
    if (plain?.choices?.length && typeof plain.choices[0].message?.content === 'string') {
      const m = plain.choices[0].message as Record<string, unknown>
      m.content = stripThinking(String(m.content))
    }
    // Thinking stays upstream-only: delete the reasoning fields so the shared
    // translator (openAIToAnthropicResponse) has nothing to render for prime.
    const pm = plain?.choices?.[0]?.message as Record<string, unknown> | undefined
    if (pm) {
      delete pm.reasoning
      delete pm.thinking
      delete pm.reasoning_content
    }
    noteOllamaHostOk(hostUrl)
    return finishForIde((plain ?? {}) as Record<string, unknown>, openai.max_tokens)
  } catch (e) {
    failHost(e)
    throw e
  }
}
