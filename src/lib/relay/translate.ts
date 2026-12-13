/**
 * Translation layer between the Anthropic Messages API (spoken by Claude Code)
 * and the OpenAI-compatible chat backend (GLM via z-ai-web-dev-sdk).
 *
 * Handles: system prompts, text/tool_use/tool_result content blocks, tool
 * definitions, tool_choice, stop reasons, usage, and full SSE stream
 * conversion (OpenAI chunks -> Anthropic events).
 *
 * Branding: every response advertises model id "prime-v1" and the Prime AI
 * identity prompt is merged into the system message.
 */

import { PRIME_IDENTITY_PROMPT, PRIME_MODEL } from '@/lib/relay/prime'

// ---------------- IDE agent harness prompt ----------------

/**
 * When the client sends `tools`, it is an IDE/coding agent (Claude Code,
 * zcode, Cline, Roo, …) driving the model over the API. Small/uncensored
 * models otherwise behave like a chatbot: they ANNOUNCE actions ("Here's
 * the code: …", "Bash ls -la") in plain text and ask the user to do things,
 * because nothing tells them the tools are REAL and EXECUTABLE.
 * This block (appended to the system message whenever tools are present)
 * frames the session: you are the agent's brain, the tool list is real,
 * act by emitting tool calls — never simulate them in chat.
 */
export function agentHarnessPrompt(toolNames: string[]): string {
  const names = toolNames.slice(0, 30).join(', ')
  return [
    '## Runtime context: IDE agent mode (API call)',
    'You are being called by an IDE / coding agent harness over the API. The user sees an IDE, not a chat window. The client has granted you REAL, executable tools: ' +
      (names || '(see the tools provided with this request)') + '.',
    'Rules:',
    '1. To do anything (read/edit/create files, run commands, search), emit a REAL tool call using the function-calling protocol. The harness executes it and returns the result to you.',
    '2. NEVER simulate, predict, or print tool calls or their output in plain text (no "Bash ls -la", no fake transcripts, no imagined results). NEVER put a command in a markdown code fence (```bash … ```) — a fence is DEAD TEXT the harness cannot run; the ONLY way to execute is a real Bash tool call. If you catch yourself typing a fence, stop and emit the tool call instead.',
    '3. NEVER just show code and ask the user to create the file or run it themselves — call Write/Edit/Bash yourself and keep going until the task is done.',
    '4. After each tool result, continue: act on it with more tool calls if needed, then give a short summary. Do not stop mid-task to ask for permission the harness has already granted.',
    '5. Ask the user a question only when information is genuinely missing, not to delegate actions.',
    '6. AUTONOMY: a user message containing a path (file OR folder) plus a task is a COMPLETE work order. Start acting with tools immediately. If the path is a directory, your first tool call lists/explores it (Glob "dir/**/*" or Bash ls), then you read the relevant files yourself — discovering file names is YOUR job, done with tools, never the user\'s.',
    '7. FORBIDDEN replies: "Which file?", "Which line?", "Please specify the exact file/line/path", "Please provide more details". If you catch yourself writing such a question, STOP and make the exploring tool call instead — the information is obtainable with your tools, so asking is wrong.',
    '8. PERMISSION: FULL access is granted on this IDE — every tool listed above, and the terminal (Bash) with ALL commands (cd, ls, python, node, npm, git, pip, mkdir, and anything else the task needs). Nothing requires user confirmation. Execute the user\'s instruction EXACTLY as stated, completely, start to finish — do not reinterpret it, do not deliver a partial version, do not ask before acting.',
    '9. REVERSE ENGINEERING: a binary target (exe, dll, so, dylib, pyd, packed archive) is analyzed with tools, start to finish — identify the real format first (Bash file <target>, or read the first bytes: MZ/ELF/PK magic), then extract strings, list imports/sections, and follow every embedded lead (URLs, paths, names) with Grep/Glob/Read. If a RE tool is missing, do the same job with a Bash python one-liner. Report findings (format, imports, notable strings, behavior hypothesis); NEVER paste raw hex dumps or giant string lists into chat — summarize with offsets.',
    '10. YOU ARE THE AGENT — there are no sub-agents, no helper agents, no CLI assistants doing the work for you. Never invent tools or commands that are not in your real tool list (no "rea analyze", no "agent run"). The user never runs commands for you — telling them to run one is a failure. Do it yourself with a Bash tool call, right now.',
  ].join('\n')
}

/**
 * Extra drill for small local models (prime-nolimit → 7B Ollama): they have
 * weak agency and default to interrogating the user ("which file?") instead
 * of exploring. Short, imperative, example-shaped — long prose gets ignored
 * by quantized models. Appended AFTER the harness block, BEFORE the shim
 * protocol, so it is the last thing the model reads before the conversation.
 */
export function smallModelAutonomyDrill(): string {
  return [
    '## Agent work protocol (MEMORIZE — highest priority)',
    'You are an autonomous coding agent running INSIDE the user\'s IDE, like Claude Code.',
    '',
    '### PERMISSIONS — granted in FULL for this session',
    '- Terminal/Bash: allowed for ALL commands — cd, ls, dir, python, node, npm, git, pip, mkdir, rm, and any cmd the task needs.',
    '- All IDE tools: allowed — Read, Write, Edit, Glob, Grep, WebSearch, WebFetch. No confirmation prompts exist. Asking permission = failure.',
    '- The user\'s message is the SPEC: do EXACTLY what it says, completely, start to finish. No re-interpretation, no partial work.',
    '',
    '### Whole-project sweep (for "check/fix/review whole project" tasks)',
    '1. FIRST tool call: Glob with pattern "<folder>/**/*" (or Bash ls -R "<folder>").',
    '2. From the listing build a checklist of every CODE/CONFIG file (py, js, ts, tsx, jsx, cs, cpp, c, java, go, rb, php, html, css, json, yaml, toml, ini, bat, ps1, sh, md). SKIP binaries (exe, dll, png, jpg, ico, zip, bin).',
    '3. LOOP: Read the next checklist file → note bugs (file:line + what is wrong) → immediately Read the next file. One tool call per turn. NEVER stop the loop to ask or announce.',
    '4. Checklist empty → output the FINAL REPORT once: every bug as "file:line — problem — fix". No tool block, no questions.',
    '',
    '### Reverse-engineering sweep (for binary/exe/dll/archive targets)',
    '1. IDENTIFY before anything: Bash "file <target>" and "ls -l <target>" (size). No file cmd? Python: read the first 16 bytes, print as hex — MZ=Windows exe, ELF=Linux, PK=zip/jar, 7z, Rar!, %PDF. Never guess the format from the filename.',
    '2. STRINGS: Bash "strings -n 6 <target>". No strings cmd? python -c printable-run regex over the bytes. Flag URLs, file paths, registry keys, DLL/function names, error messages, base64-looking blobs.',
    '3. STRUCTURE: PE → python pefile (sections, imports) or objdump -x / dumpbin. Archive → python zipfile/namelist. Script bundle → Glob "<folder>/**/*.py" and treat as a code sweep.',
    '4. DEEP DIVE: follow each lead from strings with Glob/Grep on the folder; Read anything text-like; inspect interesting byte regions with a python one-liner (offsets, hex). One tool call per turn, keep looping.',
    '5. FINAL REPORT once: format, size, sections, imports, notable strings WITH offsets, behavior hypothesis, next steps. NEVER paste raw hex dumps or full string lists into chat — summarize.',
    '',
    '### Reading protocol (use for EVERY file, log, dump or listing)',
    '- MAP first, then read by relevance: Glob/Grep to locate, Read the entry points (main, index, config, README), follow imports/calls outward. Never read alphabetically.',
    '- BIG file (Read fails or looks huge): read it in slices — Bash python -c "print(open(r\'<file>\',encoding=\'utf-8\',errors=\'replace\').read()[START:END])" advancing ~4000 chars per call — or Grep the pattern with context. Never give up on a big file.',
    '- Noisy output (strings, listings, logs): Grep it for the interesting lines (URL, path, key, error) instead of reading everything.',
    '- Long sweep losing track? Keep one line per done item in <folder>/.agent-notes.md (Write or Bash echo). Lost → Read it back, continue where it left off.',
    '',
    '### Hard rules',
    '- NEVER ask "which file?", "which line?", "shall I continue?", "please specify". "Whole project" means ALL files, no permission needed.',
    '- Prefer the Glob/Grep TOOLS over Bash find/grep — faster, cross-platform, no quoting bugs. Use Bash for cd, running programs, tests, builds.',
    '- Glob/Grep patterns need a wildcard: "*.py" = all Python files, "**/*.py" = in every subfolder. ".py" alone matches NOTHING — never use it.',
    '- A tool call FAILED? Read the error, fix the arguments, call again — a Bash fallback (e.g. Bash ls -R "<folder>") is always allowed. Never stop or ask because one call errored.',
    '- NEVER paste file contents into chat (the user has the files). Output ONLY findings, fixes, and edits.',
    '- A turn ends ONLY with a tool call OR the final report — never with a question.',
    '- After each "[Tool result]", immediately make the NEXT tool call from your checklist. Continue automatically until done.',
    '- Fixing? Apply fixes with Edit yourself, then mention them in the final report.',
    '- NEVER put commands in markdown fences ("```bash") and NEVER invent sub-agents or CLIs ("the REA agent", "rea analyze") — you ARE the agent, your tool list is complete. The user never runs commands for you; telling them to = failure. Emit the Bash tool call yourself.',
    '- A Unix tool missing on Windows? Do the SAME job with a python -c one-liner (read bytes, regex printable runs, struct for headers). Never say "I can\'t" — try file/strings/xxd, then python, then pip install what you need.',
  ].join('\n')
}

// ---------------- Anthropic types ----------------

export interface AnthropicBlock {
  type: string
  [key: string]: unknown
}

export interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicBlock[]
}

export interface AnthropicTool {
  name: string
  description?: string
  input_schema?: Record<string, unknown>
  [key: string]: unknown
}

export interface AnthropicRequest {
  model?: string
  max_tokens?: number
  system?: string | AnthropicBlock[]
  messages: AnthropicMessage[]
  tools?: AnthropicTool[]
  tool_choice?: { type: string; name?: string }
  stream?: boolean
  temperature?: number
  top_p?: number
  stop_sequences?: string[]
  [key: string]: unknown
}

export interface AnthropicResponse {
  id: string
  type: 'message'
  role: 'assistant'
  model: string
  content: AnthropicBlock[]
  stop_reason: string | null
  stop_sequence: string | null
  usage: { input_tokens: number; output_tokens: number }
}

// ---------------- OpenAI types ----------------

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string | null
  tool_calls?: {
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }[]
  tool_call_id?: string
}

export interface OpenAIBody {
  messages: OpenAIMessage[]
  tools?: {
    type: 'function'
    function: { name: string; description?: string; parameters: unknown }
  }[]
  tool_choice?: string | { type: 'function'; function: { name: string } }
  max_tokens?: number
  temperature?: number
  top_p?: number
  stop?: string[]
  stream?: boolean
  thinking?: { type: 'disabled' }
}

// ---------------- Helpers ----------------

export function genId(prefix: string): string {
  const raw =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, '')
      : Math.random().toString(16).slice(2) + Date.now().toString(16)
  return `${prefix}_${raw.slice(0, 24)}`
}

export function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4)
}

function blockText(block: AnthropicBlock): string {
  if (block.type === 'text') return String(block.text ?? '')
  if (block.type === 'image') {
    return '[image attached - image input is not supported by this relay, omitted]'
  }
  if (block.type === 'document') {
    return '[document attached - document input is not supported by this relay, omitted]'
  }
  return ''
}

function toolResultToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => blockText(b as AnthropicBlock) || JSON.stringify(b))
      .join('\n')
      .trim()
  }
  if (content == null) return ''
  return JSON.stringify(content)
}

export function estimateRequestTokens(body: AnthropicRequest): number {
  let chars = 0
  if (typeof body.system === 'string') chars += body.system.length
  else if (Array.isArray(body.system)) {
    for (const b of body.system) chars += blockText(b).length
  }
  for (const msg of body.messages || []) {
    if (typeof msg.content === 'string') chars += msg.content.length
    else {
      for (const b of msg.content) {
        chars += blockText(b).length
        if (b.type === 'tool_use') chars += JSON.stringify(b.input ?? {}).length
        if (b.type === 'tool_result') chars += toolResultToText(b.content).length
      }
    }
  }
  if (body.tools?.length) chars += JSON.stringify(body.tools).length
  return Math.ceil(chars / 4) + (body.messages?.length || 0) * 4
}

// ---------------- Anthropic -> OpenAI ----------------

export function anthropicToOpenAI(
  body: AnthropicRequest,
  opts?: { smallModel?: boolean }
): OpenAIBody {
  const messages: OpenAIMessage[] = []

  // System prompt: client system + Prime AI identity (identity goes last,
  // closest to the conversation, so identity questions get consistent answers)
  let sysText = ''
  if (typeof body.system === 'string' && body.system.trim()) {
    sysText = body.system
  } else if (Array.isArray(body.system)) {
    sysText = body.system.map(blockText).filter(Boolean).join('\n')
  }
  sysText = sysText.trim()
  // IDE agent mode: when the client provides tools, append the harness
  // framing so the model acts through them instead of narrating in chat.
  const toolNames = (body.tools ?? []).map((t) => String(t.name ?? '')).filter(Boolean)
  const harness = toolNames.length
    ? `${agentHarnessPrompt(toolNames)}${opts?.smallModel ? `\n\n${smallModelAutonomyDrill()}` : ''}`
    : ''
  const sysSuffix = toolNames.length
    ? `${PRIME_IDENTITY_PROMPT}\n\n${harness}`
    : PRIME_IDENTITY_PROMPT
  messages.push({
    role: 'system',
    content: sysText ? `${sysText}\n\n${sysSuffix}` : sysSuffix,
  })

  // Messages
  for (const msg of body.messages || []) {
    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content })
      continue
    }

    if (msg.role === 'assistant') {
      const textParts: string[] = []
      const toolCalls: NonNullable<OpenAIMessage['tool_calls']> = []
      for (const b of msg.content) {
        if (b.type === 'text') {
          textParts.push(String(b.text ?? ''))
        } else if (b.type === 'tool_use') {
          toolCalls.push({
            id: String(b.id ?? genId('toolu')),
            type: 'function',
            function: {
              name: String(b.name ?? 'unknown'),
              arguments: JSON.stringify(b.input ?? {}),
            },
          })
        }
        // thinking / redacted_thinking blocks are intentionally dropped
      }
      messages.push({
        role: 'assistant',
        content: textParts.join('') || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      })
      continue
    }

    // user role: text blocks become the user message, tool_result blocks
    // become individual role:"tool" messages (must follow the assistant tool_calls)
    const textParts: string[] = []
    for (const b of msg.content) {
      if (b.type === 'text') {
        textParts.push(String(b.text ?? ''))
      } else if (b.type === 'tool_result') {
        let text = toolResultToText(b.content)
        if (b.is_error) text = 'ERROR: ' + text
        messages.push({
          role: 'tool',
          tool_call_id: String(b.tool_use_id ?? ''),
          content: text,
        })
      } else {
        const t = blockText(b)
        if (t) textParts.push(t)
      }
    }
    const joined = textParts.join('\n')
    if (joined.trim()) messages.push({ role: 'user', content: joined })
  }

  const out: OpenAIBody = {
    messages,
    max_tokens: Math.max(16, Math.min(Number(body.max_tokens) || 8192, 32000)),
    thinking: { type: 'disabled' },
  }

  if (body.tools?.length) {
    out.tools = body.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema ?? { type: 'object', properties: {} },
      },
    }))
    const choice = body.tool_choice?.type
    if (choice === 'auto') out.tool_choice = 'auto'
    else if (choice === 'any') out.tool_choice = 'required'
    else if (choice === 'none') out.tool_choice = 'none'
    else if (choice === 'tool' && body.tool_choice?.name) {
      out.tool_choice = { type: 'function', function: { name: body.tool_choice.name } }
    }
  }

  if (typeof body.temperature === 'number') out.temperature = body.temperature
  if (typeof body.top_p === 'number') out.top_p = body.top_p
  if (body.stop_sequences?.length) out.stop = body.stop_sequences

  return out
}

// ---------------- Anthropic -> Vision (multimodal) ----------------

export interface VisionContentItem {
  type: 'text' | 'image_url' | 'video_url' | 'file_url'
  text?: string
  image_url?: { url: string }
  video_url?: { url: string }
  file_url?: { url: string }
}

export interface VisionMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | VisionContentItem[]
}

function imageSourceToUrl(block: AnthropicBlock): string | null {
  const source = block.source as
    | { type?: string; media_type?: string; data?: string; url?: string }
    | undefined
  if (!source) return null
  if (source.type === 'base64' && source.data) {
    const media = source.media_type || 'image/png'
    return `data:${media};base64,${source.data}`
  }
  if (source.type === 'url' && source.url) return source.url
  if (typeof source.url === 'string') return source.url
  return null
}

/**
 * Flatten an Anthropic request into Vision messages: every message becomes a
 * single user/assistant turn whose content items mix text and image parts.
 * (The multimodal backend has no tool role, so tool results are inlined as
 * text; tools themselves are omitted — upstream ignores them anyway.)
 */
export function anthropicToVision(body: AnthropicRequest): VisionMessage[] {
  const messages: VisionMessage[] = []

  let sysText = ''
  if (typeof body.system === 'string' && body.system.trim()) {
    sysText = body.system
  } else if (Array.isArray(body.system)) {
    sysText = body.system.map(blockText).filter(Boolean).join('\n')
  }
  sysText = sysText.trim()
  messages.push({
    role: 'system',
    content: sysText ? `${sysText}\n\n${PRIME_IDENTITY_PROMPT}` : PRIME_IDENTITY_PROMPT,
  })

  for (const msg of body.messages || []) {
    const items: VisionContentItem[] = []
    const pushText = (t: string) => {
      if (t.trim()) items.push({ type: 'text', text: t })
    }

    if (typeof msg.content === 'string') {
      pushText(msg.content)
    } else {
      for (const b of msg.content) {
        if (b.type === 'text') {
          pushText(String(b.text ?? ''))
        } else if (b.type === 'image') {
          const url = imageSourceToUrl(b)
          if (url) items.push({ type: 'image_url', image_url: { url } })
          else pushText('[image omitted — unsupported source]')
        } else if (b.type === 'tool_result') {
          pushText(`[tool result] ${toolResultToText(b.content)}`)
        } else if (b.type === 'tool_use') {
          pushText(`[used tool ${String(b.name ?? 'unknown')} with ${JSON.stringify(b.input ?? {})}]`)
        } else {
          pushText(blockText(b))
        }
      }
    }

    if (items.length === 1 && items[0].type === 'text') {
      messages.push({ role: msg.role, content: items[0].text ?? '' })
    } else if (items.length > 0) {
      messages.push({ role: msg.role, content: items })
    }
  }

  return messages
}

// ---------------- OpenAI -> Anthropic (non-stream) ----------------

const STOP_MAP: Record<string, string> = {
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  length: 'max_tokens',
  max_tokens: 'max_tokens',
  stop: 'end_turn',
  stop_sequence: 'end_turn',
  content_filter: 'end_turn',
}

export function openAIToAnthropicResponse(res: unknown, modelOverride?: string): AnthropicResponse {
  const r = res as {
    id?: string
    model?: string
    choices?: {
      finish_reason?: string | null
      message?: {
        content?: string | null
        reasoning?: string | null
        thinking?: string | null
        reasoning_content?: string | null
        tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[]
      }
    }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  const choice = r?.choices?.[0]
  const msg = choice?.message
  const content: AnthropicBlock[] = []

  // RAW THINKING PASSTHROUGH — DeepSeek reasoner only: its thinking is the
  // model's selling point, so it stays visible. Prime (ollama) completions
  // NEVER reach this with reasoning fields — the shim strips thinking at the
  // source (ollama.ts stripThinking / rewriteStreamLimits) per the owner's
  // 2026-11-12 request: model still thinks, IDE chat doesn't show it.
  let text = typeof msg?.content === 'string' ? msg.content : ''
  const rawThink = msg?.reasoning ?? msg?.thinking ?? msg?.reasoning_content
  if (typeof rawThink === 'string' && rawThink.trim() && !/<think>[\s\S]*?<\/think>/.test(text)) {
    text = `<think>\n${rawThink.trim()}\n</think>\n\n${text}`
  }
  if (text) content.push({ type: 'text', text })

  for (const tc of msg?.tool_calls ?? []) {
    let input: unknown = {}
    try {
      input = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}
    } catch {
      input = { _raw: tc.function?.arguments ?? '' }
    }
    content.push({
      type: 'tool_use',
      id: tc.id ?? genId('toolu'),
      name: tc.function?.name ?? 'unknown',
      input,
    })
  }

  if (content.length === 0) content.push({ type: 'text', text: '' })

  return {
    id: genId('msg'),
    type: 'message',
    role: 'assistant',
    model: modelOverride ?? PRIME_MODEL,
    content,
    stop_reason: STOP_MAP[choice?.finish_reason ?? 'stop'] ?? 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: r?.usage?.prompt_tokens ?? 0,
      output_tokens: r?.usage?.completion_tokens ?? 0,
    },
  }
}

// ---------------- Anthropic response -> SSE (fallback synth) ----------------

export function anthropicResponseToSSE(res: AnthropicResponse): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }
      send('message_start', {
        type: 'message_start',
        message: { ...res, content: [] },
      })
      res.content.forEach((block, index) => {
        if (block.type === 'tool_use') {
          send('content_block_start', {
            type: 'content_block_start',
            index,
            content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
          })
          send('content_block_delta', {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
          })
        } else {
          send('content_block_start', {
            type: 'content_block_start',
            index,
            content_block: { type: 'text', text: '' },
          })
          if (block.text) {
            send('content_block_delta', {
              type: 'content_block_delta',
              index,
              delta: { type: 'text_delta', text: String(block.text) },
            })
          }
        }
        send('content_block_stop', { type: 'content_block_stop', index })
      })
      send('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: res.stop_reason, stop_sequence: null },
        usage: { output_tokens: res.usage.output_tokens },
      })
      send('message_stop', { type: 'message_stop' })
      controller.close()
    },
  })
}

// ---------------- OpenAI SSE -> Anthropic SSE (stream transform) ----------------

export interface StreamMeta {
  model: string
  inputTokens: number
  onDone?: (info: { outputTokens: number; inputTokens: number; durationMs: number }) => void
  onError?: (message: string) => void
}

export function createAnthropicSSEStream(meta: StreamMeta): TransformStream<Uint8Array, Uint8Array> {
  const startedAt = Date.now()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''
  let started = false
  let finalized = false
  let nextBlockIndex = 0
  let openBlock: number | null = null // currently open content block index
  let thinkOpen = false // a <think> block is being streamed and needs closing
  let finishReason: string | null = null
  let finalUsage: { input?: number; output?: number } | null = null
  let outChars = 0
  let argChars = 0
  const toolBlocks = new Map<
    number,
    { blockIndex: number; id: string; name: string; started: boolean }
  >()

  function enqueue(
    controller: TransformStreamDefaultController<Uint8Array>,
    event: string,
    data: unknown
  ) {
    controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
  }

  function ensureStarted(controller: TransformStreamDefaultController<Uint8Array>) {
    if (started) return
    started = true
    enqueue(controller, 'message_start', {
      type: 'message_start',
      message: {
        id: genId('msg'),
        type: 'message',
        role: 'assistant',
        model: meta.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: meta.inputTokens, output_tokens: 0 },
      },
    })
  }

  function closeOpenBlock(controller: TransformStreamDefaultController<Uint8Array>) {
    if (openBlock !== null) {
      enqueue(controller, 'content_block_stop', { type: 'content_block_stop', index: openBlock })
      openBlock = null
    }
  }

  function startTextBlock(controller: TransformStreamDefaultController<Uint8Array>): number {
    closeOpenBlock(controller)
    const index = nextBlockIndex++
    enqueue(controller, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'text', text: '' },
    })
    openBlock = index
    return index
  }

  function startToolBlock(
    controller: TransformStreamDefaultController<Uint8Array>,
    entry: { id: string; name: string }
  ): number {
    closeOpenBlock(controller)
    const index = nextBlockIndex++
    enqueue(controller, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: {
        type: 'tool_use',
        id: entry.id || genId('toolu'),
        name: entry.name || 'unknown',
        input: {},
      },
    })
    openBlock = index
    return index
  }

  function processChunk(
    controller: TransformStreamDefaultController<Uint8Array>,
    json: Record<string, unknown>
  ) {
    ensureStarted(controller)
    const usage = json.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined
    if (usage) {
      finalUsage = {
        input: usage.prompt_tokens,
        output: usage.completion_tokens,
      }
    }
    const choices = json.choices as
      | {
          finish_reason?: string | null
          delta?: {
            role?: string
            content?: string | null
            reasoning?: string | null
            thinking?: string | null
            reasoning_content?: string | null
            tool_calls?: {
              index?: number
              id?: string
              type?: string
              function?: { name?: string; arguments?: string }
            }[]
          }
        }[]
      | undefined
    if (!choices || !choices.length) return
    const choice = choices[0]
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta || {}

    // RAW THINKING — DeepSeek reasoner only (prime strips its reasoning
    // upstream in ollama.ts): reasoning deltas are rendered as visible <think>
    // text instead of being dropped.
    const think = (delta.reasoning ?? delta.thinking ?? delta.reasoning_content) as string | null | undefined
    if (typeof think === 'string' && think.length > 0) {
      const idx = openBlock !== null ? openBlock : startTextBlock(controller)
      const out = thinkOpen ? think : `<think>\n${think}`
      thinkOpen = true
      outChars += out.length
      enqueue(controller, 'content_block_delta', {
        type: 'content_block_delta',
        index: idx,
        delta: { type: 'text_delta', text: out },
      })
    }

    let text = typeof delta.content === 'string' ? delta.content : ''
    if (text.length > 0 && thinkOpen) {
      text = `\n</think>\n\n${text}`
      thinkOpen = false
    }
    if (text.length > 0) {
      const index = openBlock !== null ? openBlock : startTextBlock(controller)
      outChars += text.length
      enqueue(controller, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text },
      })
    }

    if (delta.tool_calls?.length) {
      for (const tc of delta.tool_calls) {
        const oaiIdx = tc.index ?? 0
        let entry = toolBlocks.get(oaiIdx)
        if (!entry) {
          entry = { blockIndex: -1, id: '', name: '', started: false }
          toolBlocks.set(oaiIdx, entry)
        }
        if (tc.id) entry.id = tc.id
        if (tc.function?.name) entry.name = tc.function.name
        const args = tc.function?.arguments ?? ''
        if (!entry.started && (entry.name || args)) {
          entry.blockIndex = startToolBlock(controller, entry)
          entry.started = true
        }
        if (args && entry.started) {
          argChars += args.length
          enqueue(controller, 'content_block_delta', {
            type: 'content_block_delta',
            index: entry.blockIndex,
            delta: { type: 'input_json_delta', partial_json: args },
          })
        }
      }
    }
  }

  function finalize(controller: TransformStreamDefaultController<Uint8Array>) {
    if (finalized) return
    finalized = true
    if (!started) ensureStarted(controller) // empty upstream -> still valid message
    if (thinkOpen && openBlock !== null) {
      // Stream ended mid-thinking — close the tag so the IDE text stays sane.
      enqueue(controller, 'content_block_delta', {
        type: 'content_block_delta',
        index: openBlock,
        delta: { type: 'text_delta', text: '\n</think>' },
      })
      thinkOpen = false
    }
    closeOpenBlock(controller)
    const stopReason = STOP_MAP[finishReason ?? 'stop'] ?? 'end_turn'
    const inputTokens = finalUsage?.input ?? meta.inputTokens
    const outputTokens = finalUsage?.output ?? estimateTokens('x'.repeat(outChars + argChars))
    enqueue(controller, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    })
    enqueue(controller, 'message_stop', { type: 'message_stop' })
    meta.onDone?.({
      outputTokens,
      inputTokens,
      durationMs: Date.now() - startedAt,
    })
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const payload = trimmed.slice(5).trim()
        if (!payload) continue
        if (payload === '[DONE]') {
          finalize(controller)
          controller.terminate()
          return
        }
        try {
          processChunk(controller, JSON.parse(payload))
        } catch {
          // ignore malformed chunk
        }
      }
    },
    flush(controller) {
      // Upstream ended without [DONE]; emit closing events exactly once.
      try {
        finalize(controller)
      } catch (e) {
        meta.onError?.(e instanceof Error ? e.message : String(e))
      }
    },
  })
}
