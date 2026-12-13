// Tests for the prime-nolimit shim lane: parseToolCall fallbacks + history
// rendering + announce-only detection. Local only — never touches any upstream.
import { parseToolCall, flattenShimMessages, isAnnounceOnly, hasBrokenToolBlock, finishForIde, nativeToOpenAI, shimProtocolPrompt, matchUpstreamModel, stripThinking, rewriteStreamLimits, busyTimeoutMs, aggregateNativeStream, pickOllamaHost, noteOllamaHostBusy, noteOllamaHostOk, ollamaHealthyAlternative, ollamaHostList, ollamaHostCount, resetOllamaHostPool } from '../src/lib/relay/ollama'
import { agentPromptBlock } from '../src/lib/relay/agent-prompt'
import { resolvePrimeModel, failoverChain, providerOf } from '../src/lib/relay/models'
import { openAIToAnthropicResponse } from '../src/lib/relay/translate'
import type { OpenAIMessage } from '../src/lib/relay/translate'
import { UpstreamPool, parseHostLines, hostLabel } from '../src/lib/relay/ai'
import type { PoolEntry } from '../src/lib/relay/ai'
import { withUpstreamRetry, resetUpstreamBreaker } from '../src/lib/relay/upstream-resilience'
import { classifyBotUa, looksLikeScriptClient } from '../src/lib/security/bots'
import { SlidingWindowLimiter } from '../src/lib/security/rate-limit'
import { honeypotHit } from '../src/lib/security/honeypot'
import { securityHeaders } from '../src/lib/security/headers'

let pass = 0
let fail = 0
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { pass++; console.log(`  ok  ${label}`) }
  else { fail++; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
}

// 1. The EXACT failure from the user's IDE transcript: imitation prose +
//    invalid JSON (lone backslashes in a Windows path).
const t1 = `Ah, I see. Let's proceed.\n\n[Called tool] Read with {"file_path":"C:\\Users\\Admin\\Downloads\\BSI-Customizer-3.1.1-win64\\greet.py"}`
const p1 = parseToolCall(t1)
check('imitation prose + broken JSON → real call', !!p1 && p1.call.name === 'Read')
const args1 = p1 ? (JSON.parse(p1.call.arguments) as { file_path?: string }) : null
check('Windows path repaired', args1?.file_path === 'C:\\Users\\Admin\\Downloads\\BSI-Customizer-3.1.1-win64\\greet.py', JSON.stringify(args1))

// 2. Proper protocol block still parses (valid JSON).
const t2 = `Checking now.\n<<<TOOL_CALL>>>{"name":"Glob","arguments":{"pattern":"C:/x/**/*"}}<<<END>>>`
const p2 = parseToolCall(t2)
check('marker block parses', !!p2 && p2.call.name === 'Glob' && p2.before === 'Checking now.')

// 3. Marker block with broken JSON (lone backslashes) parses.
const t3 = `<<<TOOL_CALL>>>{"name":"Read","arguments":{"file_path":"C:\\a\\b.py"}}<<<END>>>`
const p3 = parseToolCall(t3)
check('marker block + broken JSON parses', !!p3 && p3.call.name === 'Read')

// 4. Bare {"name":...} narration shape still parses.
const t4 = `Here: {"name":"Bash","arguments":{"command":"ls -la"}}`
const p4 = parseToolCall(t4)
check('bare name/arguments object parses', !!p4 && p4.call.name === 'Bash')

// 5. Plain answer with no call → null (no false positive).
const t5 = 'The project has 3 bugs: greet.py:1 prints instead of returning. Shall I fix them?'
check('plain text → null', parseToolCall(t5) === null)

// 6. Multi-arg call with nested braces + Windows path in imitation shape.
const t6 = `[Called tool] Edit with {"file_path":"C:\\proj\\main.py","old_string":"x = 1","new_string":"x = {\\'a\\': 2}"}`
const p6 = parseToolCall(t6)
check('imitation with nested braces parses', !!p6 && p6.call.name === 'Edit')

// 7. THE EXACT failure from the latest IDE transcript: protocol block whose
//    command value has UNESCAPED inner quotes (find "C:\..." -name ".py")
//    plus lone backslashes. Both repairs must combine into a real call.
const cmd = 'find "C:\\Users\\Admin\\Downloads\\BSI-Customizer-3.1.1-win64" -type f ( -name ".py" -o -name "*.sh" )'
const rawArgs = '{"name":"Bash","arguments":{"command":"find "C:\\Users\\Admin\\Downloads\\BSI-Customizer-3.1.1-win64" -type f ( -name ".py" -o -name "*.sh" )"}}'
const t7a = `Filtering out non-code files:\n\n<<<TOOL_CALL>>>${rawArgs}`
const p7a = parseToolCall(t7a)
check('transcript block (no END marker) parses', !!p7a && p7a.call.name === 'Bash')
const args7 = p7a ? (JSON.parse(p7a.call.arguments) as { command?: string }) : null
check('shell command value intact', args7?.command === cmd, JSON.stringify(args7?.command))
const t7b = `Filtering out non-code files:\n\n<<<TOOL_CALL>>>${rawArgs}<<<END>>>`
const p7b = parseToolCall(t7b)
check('transcript block (with END marker) parses', !!p7b && p7b.call.name === 'Bash' && JSON.parse(p7b.call.arguments).command === cmd)

// 8. Valid escaped JSON still parses directly (no repair distortion).
const t8 = `<<<TOOL_CALL>>>{"name":"Bash","arguments":{"command":"echo \\"done\\" && cd \\"C:\\\\dir\\" && dir"}}<<<END>>>`
const p8 = parseToolCall(t8)
check('valid escaped JSON untouched', !!p8 && (JSON.parse(p8.call.arguments) as { command: string }).command === 'echo "done" && cd "C:\\dir" && dir')

// 9. tool_choice / no false positive on JSON-looking prose with quotes.
const t9 = 'The command is: find "file" -name "*.js" — run it yourself.'
check('plain prose with quotes → null', parseToolCall(t9) === null)

// 10. THE EXACT stray-text failure: the 7B aborted a half-written block,
//     leaving "TOOL_CALL" + "}" garbage before the real block. Must parse
//     AND the user-visible `before` text must be scrubbed clean.
const t10 = `Filtering out non-code files:\n\nTOOL_CALL\n}\n<<<TOOL_CALL>>>${rawArgs}<<<END>>>`
const p10 = parseToolCall(t10)
check('stray TOOL_CALL/} text still parses', !!p10 && p10.call.name === 'Bash' && (p10 ? JSON.parse(p10.call.arguments).command === cmd : false))
const before10 = p10?.before ?? ''
check('stray fragments scrubbed from visible text', before10 === 'Filtering out non-code files:' && !before10.includes('TOOL_CALL') && !before10.includes('}'), JSON.stringify(before10))
const p10b = parseToolCall('Analyzing…\nEND\n<<<TOOL_CALL>>>{"name":"Read","arguments":{"file_path":"a.py"}}<<<END>>>')
check('stray END fragment scrubbed too', !!p10b && p10b.before === 'Analyzing…' && p10b.call.name === 'Read', JSON.stringify(p10b?.before))

// 11. THE EXACT fence failure: model presents a command in a ```bash fence
//     (chat style, "REA agent" hallucination included) instead of calling
//     Bash. The fence is dead text → convert to a REAL Bash call.
const t11 = `Absolutely! I have full access. Let's use the REA agent to analyze the app's code.\n\n\`\`\`bash\nrea analyze app --module login\n\`\`\`\nThis command will help us identify the login module.`
const p11 = parseToolCall(t11)
check('bash fence → real Bash call', !!p11 && p11.call.name === 'Bash')
const args11 = p11 ? (JSON.parse(p11.call.arguments) as { command?: string }) : null
check('fence command intact', args11?.command === 'rea analyze app --module login', JSON.stringify(args11?.command))
check('fence stripped from visible text', !!p11 && !p11.before.includes('```') && p11.before.includes('full access'), JSON.stringify(p11?.before))

// 12. Multi-line fence → commands joined with && .
const t12 = 'Running setup:\n\n```bash\ncd C:\\proj\nls -la\n```'
const p12 = parseToolCall(t12)
const args12 = p12 ? (JSON.parse(p12.call.arguments) as { command?: string }) : null
check('multi-line fence joined with &&', !!p12 && p12.call.name === 'Bash' && args12?.command === 'cd C:\\proj && ls -la', JSON.stringify(args12?.command))

// 13. PowerShell fence → Bash call too.
const t13 = '```powershell\nGet-ChildItem C:\\app -Recurse\n```'
const p13 = parseToolCall(t13)
const args13 = p13 ? (JSON.parse(p13.call.arguments) as { command?: string }) : null
check('powershell fence → Bash call', !!p13 && p13.call.name === 'Bash' && args13?.command === 'Get-ChildItem C:\\app -Recurse')

// 14. NON-shell fences (python) are snippets to SHOW, not run → null.
const t14 = 'The bug is here:\n\n```python\ndef login(user, pwd):\n    return True\n```'
check('python fence NOT converted', parseToolCall(t14) === null)

// 15. Announce-only detection — THE EXACT failure from the latest transcript:
//     the model says "I'll do X" with NO tool call block and the turn dead-ends.
check('transcript announce #1 detected', isAnnounceOnly('Now let me create a task to systematically extract all commands and patterns from the ENIGMA_PATCHED.exe file:'))
check('transcript announce #2 detected', isAnnounceOnly("I'll systematically extract all commands and patterns from the ENIGMA_PATCHED.exe file using MCP tools and REA agent capabilities:"))
check('announce with lead-in detected', isAnnounceOnly('Let me check the project structure first...'))
check('false positive: real answer with colon NOT flagged', !isAnnounceOnly('The project has 3 bugs: greet.py:1 prints instead of returning.'))
check('false positive: closing "let me know" NOT flagged', !isAnnounceOnly('Let me know if you need anything else!'))
check('false positive: long final answer NOT flagged', !isAnnounceOnly('Here is the full analysis. I found 4 command handlers in the binary, mapped each to its argument parser, and wrote the extraction table to output/commands.md. ' + 'x'.repeat(500)))
check('false positive: empty/blank NOT flagged', !isAnnounceOnly('') && !isAnnounceOnly('   '))

// 16. History rendering: past assistant tool_calls render as protocol blocks
//    (imitation teaches the right syntax), not "[Called tool]" prose.
const history: OpenAIMessage[] = [
  { role: 'user', content: 'check the project' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"C:/proj/greet.py"}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'print("hi")' },
]
const flat = flattenShimMessages(history)
const asst = flat.find((m) => m.role === 'assistant')
check('history shows protocol block, not prose', !!asst && String(asst.content).includes('<<<TOOL_CALL>>>') && !String(asst.content).includes('[Called tool]'), String(asst?.content))
check('tool result still "[Tool result]"', flat.some((m) => m.role === 'user' && String(m.content).includes('[Tool result] Read returned:')))

// 17. ARG raw-value blocks — THE EXACT transcript failure: a whole Python
//     file inside {"content":"…"} dies on the docstring quotes. With ARG
//     blocks the content travels VERBATIM and the call parses.
const py = '#!/usr/bin/env python3\n"""\nDeep Hex/Byte Analysis of HD-Player.exe\n"""\n\nimport struct\nprint("hi")'
const t17 = `I'll now perform a deep hex/byte analysis:\n<<<TOOL_CALL>>>{"name":"Write","arguments":{"file_path":"D:/tools/hex_scan.py"}}<<<ARG content>>>\n${py}\n<<<END_ARG>>><<<END>>>`
const p17 = parseToolCall(t17)
check('ARG block Write parses', !!p17 && p17.call.name === 'Write', JSON.stringify(p17?.call.name))
const a17 = p17 ? (JSON.parse(p17.call.arguments) as { file_path?: string; content?: string }) : null
check('ARG file_path kept', a17?.file_path === 'D:/tools/hex_scan.py')
check('ARG content verbatim (quotes+newlines intact)', a17?.content === py, JSON.stringify(a17?.content?.slice(0, 60)))
check('announce text kept as before', !!p17 && p17.before.startsWith("I'll now perform"))

// 18. ARG Edit call — old_string / new_string raw blocks.
const t18 = `<<<TOOL_CALL>>>{"name":"Edit","arguments":{"file_path":"C:/app/main.py"}}<<<ARG old_string>>>\ndef login(u, p):\n    return "TODO"\n<<<END_ARG>>><<<ARG new_string>>>\ndef login(u, p):\n    return check(u, p)\n<<<END_ARG>>><<<END>>>`
const p18 = parseToolCall(t18)
check('ARG Edit parses', !!p18 && p18.call.name === 'Edit')
const a18 = p18 ? (JSON.parse(p18.call.arguments) as { old_string?: string; new_string?: string }) : null
check('Edit old_string verbatim', a18?.old_string === 'def login(u, p):\n    return "TODO"')
check('Edit new_string verbatim', a18?.new_string === 'def login(u, p):\n    return check(u, p)')

// 19. Broken JSON + ARG salvage — even if the small JSON dies, the name and
//     the raw blocks reconstruct a usable call.
const t19 = `<<<TOOL_CALL>>>{"name":"Bash","arguments":{"command":"run "C:\\dir" now"}}<<<ARG command>>>\nfind "C:\\dir" -name "*.py"\n<<<END_ARG>>><<<END>>>`
const p19 = parseToolCall(t19)
check('broken JSON + ARG salvages name', !!p19 && p19.call.name === 'Bash')
const a19 = p19 ? (JSON.parse(p19.call.arguments) as { command?: string }) : null
check('salvaged ARG command wins', a19?.command === 'find "C:\\dir" -name "*.py"')

// 20. Raw newlines inside JSON string values (no ARG blocks) — control-char
//     repair must rescue them.
const t20 = `<<<TOOL_CALL>>>{"name":"Write","arguments":{"file_path":"a.py","content":"line1
line2
line3"}}<<<END>>>`
const p20 = parseToolCall(t20)
check('raw newlines in JSON string repaired', !!p20 && p20.call.name === 'Write')
const a20 = p20 ? (JSON.parse(p20.call.arguments) as { content?: string }) : null
check('newline-repaired content intact', a20?.content === 'line1\nline2\nline3', JSON.stringify(a20?.content))

// 21. History imitation: long/multi-line args render as ARG blocks so the
//     model LEARNS the raw-value shape instead of inlining into JSON.
const bigContent = 'x'.repeat(200) + '\nsecond line'
const history21: OpenAIMessage[] = [
  { role: 'user', content: 'write the file' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c21', type: 'function', function: { name: 'Write', arguments: JSON.stringify({ file_path: 'C:/x/a.py', content: bigContent }) } }] },
  { role: 'tool', tool_call_id: 'c21', content: 'written' },
]
const flat21 = flattenShimMessages(history21)
const asst21 = flat21.find((m) => m.role === 'assistant')
const c21 = String(asst21?.content ?? '')
check('history long arg rendered as ARG block', c21.includes('<<<ARG content>>>') && c21.includes('<<<END_ARG>>>'), c21.slice(0, 120))
check('history short arg stays inline JSON', c21.includes('"file_path":"C:/x/a.py"'))

// 22. THE EXACT latest-transcript failure: the model started a Task
//     (subagent) call, the JSON died right after the marker (stray "}"), and
//     the whole subagent prompt spilled out as prose. Nothing is parseable —
//     but hasBrokenToolBlock must CATCH it so the repair nudge fires instead
//     of the raw garbage leaking to the IDE.
const t22 = `Let me try again with the Rea Agent to get the source code from the Discord APK:

<<<TOOL_CALL>>>} <<>> I need you to extract and analyze the source code from the Discord APK located at: C:\Users\Admin\Downloads\Discord Tools v7.0.0 Revamped.apk

Follow these steps:

Extract APK Content:
Use appropriate tools to extract the APK contents
Save Results:
Save all extracted source code to: C:\Users\Admin\.zcode\workspace\faa12e72-247e-4092-b743-38eb7727`
check('broken Task block detected for repair nudge', hasBrokenToolBlock(t22))
check('valid block NOT flagged broken', !hasBrokenToolBlock('Checking now.\n<<<TOOL_CALL>>>{"name":"Glob","arguments":{"pattern":"a"}}<<<END>>>'))
check('marker-free prose NOT flagged broken', !hasBrokenToolBlock('The analysis is complete. All 12 handlers are mapped.'))

// 23. THE ORIGINAL Write death: Python triple-quoted docstring INLINED in the
//     JSON content value — unescaped quotes + raw newlines. The quote-aware
//     repair pass must reconstruct the exact file content.
const pyDoc = '#!/usr/bin/env python3\n"""\nDeep Hex/Byte Analysis of HD-Player.exe\n"""\n\nimport struct\nprint("hi")'
const t23 = `I'll now perform a deep hex/byte analysis of HD-Player.exe... Let me create a script for this analysis:
<<<TOOL_CALL>>>{"name":"Write","arguments":{"file_path":"D:/tools/hex_scan.py","content":"${pyDoc}"}}<<<END>>>`
const p23 = parseToolCall(t23)
check('inline triple-quote Write repaired', !!p23 && p23.call.name === 'Write', JSON.stringify(p23?.call.name))
const a23 = p23 ? (JSON.parse(p23.call.arguments) as { file_path?: string; content?: string }) : null
check('docstring content intact after repair', a23?.content === pyDoc, JSON.stringify(a23?.content))

// 24. finishForIde — the model_output_limit_exceeded killer. A truncated
//     generation must NEVER reach the IDE as stop_reason max_tokens, and
//     usage must stay within the IDE's max_tokens budget.
const comp24 = nativeToOpenAI({ content: 'partial output...', thinking: null, toolCalls: null, doneReason: 'length', promptEval: 1000, evalCount: 20000 }, 'huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct', 0)
check('truncation stays truthful internally', comp24.choices[0].finish_reason === 'length')
const out24 = finishForIde(comp24 as unknown as Record<string, unknown>, 8192) as { choices: { finish_reason: string }[]; usage: { completion_tokens: number; total_tokens: number } }
check('truncated → clean stop for the IDE', out24.choices[0].finish_reason === 'stop')
check('usage capped to IDE budget', out24.usage.completion_tokens <= 8192 && out24.usage.total_tokens <= 1000 + 8192, JSON.stringify(out24.usage))
const out24b = finishForIde(nativeToOpenAI({ content: 'done', thinking: null, toolCalls: null, doneReason: 'stop', promptEval: 10, evalCount: 20 }, 'm', 0) as unknown as Record<string, unknown>, 8192) as { choices: { finish_reason: string }[] }
check('normal stop untouched', out24b.choices[0].finish_reason === 'stop')

// 25. THINKING HIDE (flipped 2026-11-12): the model still THINKS upstream
//     (think:true stays — better answers), but the IDE chat must NEVER show
//     the chain-of-thought. native thinking must not be attached, and the
//     Anthropic translation must carry only the answer.
const comp25 = nativeToOpenAI({ content: 'the answer', thinking: 'I should scan the binary header first...', toolCalls: null, doneReason: 'stop', promptEval: 1, evalCount: 2 }, 'm', 0)
check('native thinking NOT attached to message', (comp25.choices[0].message as { reasoning?: string }).reasoning === undefined)
const anth25 = openAIToAnthropicResponse(comp25)
const anth25text = (anth25.content[0] as { type?: string; text?: string })
check('IDE text does NOT show thinking', anth25text.type === 'text' && !!anth25text.text && !anth25text.text.includes('<think>') && !anth25text.text.includes('scan the binary header'), JSON.stringify(anth25text.text?.slice(0, 80)))
check('answer intact without thinking', !!anth25text.text && anth25text.text.includes('the answer'))

// 26. The full pipeline guarantee: whatever happens upstream, the IDE never
//     receives stop_reason max_tokens (ZCode's model_output_limit_exceeded).
const anth26 = openAIToAnthropicResponse(out24)
check('IDE never sees stop_reason max_tokens', anth26.stop_reason !== 'max_tokens', String(anth26.stop_reason))

// 27. NEW MODEL — prime-gemma (VladimirGav/gemma4-26b-16GB-VRAM-Uncensored,
//     same Ollama tunnel) resolves from the catalog with its aliases.
const g27 = resolvePrimeModel('prime-gemma')
check('prime-gemma resolves with gemma4 backend', g27.id === 'prime-gemma' && g27.backend === 'VladimirGav/gemma4-26b-16GB-VRAM-Uncensored' && g27.provider === 'ollama', JSON.stringify(g27))
check('prime-gemma4 alias resolves', resolvePrimeModel('prime-gemma4').id === 'prime-gemma')
check('prime-nolimit still on huihui', resolvePrimeModel('prime-nolimit').backend === 'huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct')
check('unknown model still falls back to glm-5.3', resolvePrimeModel('claude-sonnet-9000').id === 'glm-5.3')

// 28. CURSOR AGENT CONSTITUTION — the real Cursor Agent Prompt (from
//     x1xhlol/system-prompts-and-models-of-ai-tools) embedded with the tool
//     mapping and the one-call-per-message override.
const apb = agentPromptBlock()
check('agent constitution embeds Cursor prompt', apb.includes('<cursor_agent_prompt>') && apb.includes('</cursor_agent_prompt>') && apb.includes('You are an agent'), JSON.stringify(apb.slice(0, 80)))
check('agent constitution maps codebase_search', apb.includes('codebase_search -> Grep / Glob'))
check('agent constitution: one call per message override', apb.includes('ONE tool call per assistant message'))
check('agent constitution: autonomy rule intact', apb.includes("keep going until the user's query is completely resolved"))
check('agent constitution: apply_patch -> Edit/Write', apb.includes('apply_patch -> Edit / Write'))

// 29. Protocol rules 11/12 — subagent prompt budget + chunked writes (the
//     output-limit death: giant Task prompt and giant single Write).
const spp = shimProtocolPrompt()
check('rule 11: subagent prompt budget present', spp.includes('SUBAGENT / TASK') && spp.includes('~40 lines'))
check('rule 12: chunked writes present', spp.includes('CHUNKS') && spp.includes('~150 lines'))

// 30. UPSTREAM MODEL MATCHER — Ollama lowercases names and tags :latest, so
//     the catalog's "VladimirGav/gemma4-26b-16GB-VRAM-Uncensored" must match
//     the canonical "vladimirgav/gemma4-26b-16gb-vram-uncensored:latest";
//     otherwise prime-gemma silently landed on the huihui fallback.
const serverIds = [
  'huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct',
  'vladimirgav/gemma4-26b-16gb-vram-uncensored:latest',
]
check('matcher: gemma4 uppercase config → canonical :latest id', matchUpstreamModel('VladimirGav/gemma4-26b-16GB-VRAM-Uncensored', serverIds) === 'vladimirgav/gemma4-26b-16gb-vram-uncensored:latest', JSON.stringify(matchUpstreamModel('VladimirGav/gemma4-26b-16GB-VRAM-Uncensored', serverIds)))
check('matcher: huihui exact id still matches', matchUpstreamModel('huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct', serverIds) === 'huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct')
check('matcher: config without tag matches tagged id', matchUpstreamModel('huihui_ai/qwen3-vl-abliterated', serverIds) === 'huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct')
check('matcher: unrelated list → null', matchUpstreamModel('VladimirGav/gemma4-26b-16GB-VRAM-Uncensored', ['mistral:7b-instruct', 'llama3:8b']) === null)
check('matcher: empty list → null', matchUpstreamModel('anything', []) === null)

// 31. THINKING HIDE — content-level + stream-level. Inline <think> spans are
//     stripped from completions, and the passthrough SSE stream drops
//     reasoning deltas AND filters inline think tags even when the tag splits
//     across chunk boundaries.
check('stripThinking removes closed spans', stripThinking('<think>\nsecret plan\n</think>\n\nFinal answer') === 'Final answer')
check('stripThinking removes unclosed span', stripThinking('<think>partial chain cut by limit') === '')
check('stripThinking keeps clean text untouched', stripThinking('plain answer <div>x</div>') === 'plain answer <div>x</div>')
check('stripThinking removes multiple spans', stripThinking('<think>a</think>mid<think>b</think>end') === 'midend')

async function pumpStream(input: string): Promise<string> {
  const src = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(input))
      c.close()
    },
  })
  const reader = src.pipeThrough(rewriteStreamLimits(8192)).getReader()
  let outTxt = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    outTxt += new TextDecoder().decode(value)
  }
  return outTxt
}
const sseIn = [
  'data: {"choices":[{"delta":{"reasoning":"secret plan"}}]}',
  '',
  'data: {"choices":[{"delta":{"content":"<thi"}}]}',
  '',
  'data: {"choices":[{"delta":{"content":"nk>hidden chain</think>visible answer"}}]}',
  '',
  'data: {"choices":[{"finish_reason":"length"}],"usage":{"prompt_tokens":5,"completion_tokens":99999,"total_tokens":100004}}',
  '',
  'data: [DONE]',
  '',
].join('\n')
const sseOut = await pumpStream(sseIn)
check('stream: reasoning delta dropped', !sseOut.includes('secret plan'))
check('stream: inline think filtered across chunks', !sseOut.includes('hidden chain') && !sseOut.includes('<think>'))
check('stream: visible answer kept', sseOut.includes('visible answer'))
check('stream: length→stop + usage capped', sseOut.includes('"finish_reason":"stop"') && !sseOut.includes('99999'))

// 32. glm-5.4 — newest flagship tier. Selectable by name, part of the glm
//     failover family; the unknown-model default stays glm-5.3.
const g32 = resolvePrimeModel('glm-5.4')
check('glm-5.4 resolves', g32.id === 'glm-5.4' && g32.backend === 'glm-5.4' && g32.provider === 'glm' && g32.supportsTools, JSON.stringify(g32))
check('glm-5.4 in glm failover chain', failoverChain(g32).some((m) => m.id === 'glm-5.4') && failoverChain(g32)[0].id === 'glm-5.4')
check('glm-5.4 failover stays in glm family', failoverChain(g32).every((m) => m.provider === 'glm'))
check('unknown model still defaults to glm-5.3', resolvePrimeModel('claude-sonnet-9000').id === 'glm-5.3')

// 33. FAILOVER SCOPE — same provider ONLY (owner: "on ur host only, not
//     ollama"). The host A ↔ host B bounce happens inside the credential
//     pool (ai.ts picks the healthiest `key|baseUrl` credential per call),
//     not by swapping model families in the chain.
check('glm chain never crosses providers', failoverChain(resolvePrimeModel('glm-5.4')).every((m) => providerOf(m) === 'glm'))
check('ollama chain stays ollama only', JSON.stringify(failoverChain(resolvePrimeModel('prime-nolimit')).map((m) => m.id)) === '["prime-nolimit"]')
check('deepseek chain stays deepseek only', JSON.stringify(failoverChain(resolvePrimeModel('deepseek-chat')).map((m) => m.id)) === '["deepseek-chat"]')

// 34. OLLAMA BUSY DETECTION — a busy Ollama holds requests silently (no 429),
//     stalling the host A ↔ host B bounce. The native call now streams and
//     bails when the FIRST chunk misses busyTimeoutMs; the NDJSON chunks are
//     aggregated back into one NativeResult.
check('busyTimeoutMs default 45s', busyTimeoutMs() === 45_000)
const ndjson = [
  JSON.stringify({ model: 'm', message: { role: 'assistant', content: 'Hel' } }),
  JSON.stringify({ model: 'm', message: { role: 'assistant', content: 'lo ' } }),
  JSON.stringify({ model: 'm', message: { role: 'assistant', thinking: 'plan A' } }),
  JSON.stringify({ model: 'm', message: { role: 'assistant', thinking: ' plan B' } }),
  JSON.stringify({ model: 'm', message: { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'Read', arguments: { file_path: 'x.py' } } }] } }),
  '', // blank line — skipped
  'not json at all', // garbage line — skipped
  JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 42 }),
].join('\n')
const agg = aggregateNativeStream(ndjson)
check('aggregate: content concatenated', agg?.content === 'Hello ')
check('aggregate: thinking joined', agg?.thinking === 'plan A plan B')
check('aggregate: tool_calls mapped to string args', agg?.toolCalls?.[0]?.function?.name === 'Read' && agg.toolCalls[0].function.arguments === '{"file_path":"x.py"}')
check('aggregate: done stats captured', agg?.doneReason === 'stop' && agg?.promptEval === 100 && agg?.evalCount === 42)
check('aggregate: garbage-only stream → null', aggregateNativeStream('keepalive\n\nnoise') === null)

// 35. Z.AI HOST A ↔ HOST B LOAD POOL — owner: "z.ai is hosted on too many
//     pcs — host a / host b — if host a got high usage switch b, if b got
//     busy or got busy switch to a". parseHostLines sanitizes the saved
//     host list; the pool pick() + cooldowns implement the bidirectional
//     bounce (429/transport fail → cool → next call lands on the OTHER
//     host; success clears → back to the previous host).
check('hosts: basic parse + trailing slash strip',
  JSON.stringify(parseHostLines('https://a.example.com/\nhttps://b.example.com')) ===
  JSON.stringify(['https://a.example.com', 'https://b.example.com']))
check('hosts: commas + blanks + garbage skipped',
  JSON.stringify(parseHostLines('https://a.x, \nnot-a-url\nhttps://b.x')) ===
  JSON.stringify(['https://a.x', 'https://b.x']))
check('hosts: duplicates removed (case-insensitive)',
  parseHostLines('https://A.x\nhttps://a.x').length === 1)
check('hosts: empty input → []', parseHostLines(null)!.length === 0 && parseHostLines('')!.length === 0)
check('hostLabel: a, b, c…', hostLabel(0) === 'host-a' && hostLabel(1) === 'host-b' && hostLabel(2) === 'host-c')

function fakeEntry(id: string, label: string, kind: PoolEntry['kind']): PoolEntry {
  return {
    id, label, kind, apiKey: null, client: {} as PoolEntry['client'], clientError: null,
    cooldownUntil: 0, failures: [], authCoolUntil: 0, lastUsedAt: 0,
  }
}
// Two-host pool: A then B (same order the saved host list builds them).
const entryA = fakeEntry('host-1', 'host-a', 'host')
const entryB = fakeEntry('host-2', 'host-b', 'host')
const hostPool = new UpstreamPool([entryA, entryB])
check('A↔B: both healthy → host-a first (LRU tiebreak)', hostPool.pick().label === 'host-a')
hostPool.noteRateLimit('host-1') // host-a got high usage
check('A↔B: host-a busy → switches to host-b', hostPool.pick().label === 'host-b')
hostPool.noteRateLimit('host-2') // host-b got busy too
const anyWay = hostPool.pick()
check('A↔B: both busy → still serves (soonest cooldown)', anyWay.label === 'host-a' || anyWay.label === 'host-b')
hostPool.noteSuccess('host-1') // host-a recovered
check('A↔B: host-a recovered → bounces BACK to host-a', hostPool.pick().label === 'host-a')
hostPool.noteTransportFailure('host-1') // host-a down entirely
entryB.cooldownUntil = 0 // simulate the earlier host-b cooldown expiring (time passes)
check('A↔B: transport failure also shifts host-a → host-b', hostPool.pick().label === 'host-b')
// Hostless pool (single entry) must behave exactly as before — no regression.
const solo = new UpstreamPool([fakeEntry('builtin', 'hosted', 'hosted')])
check('single credential: pick always serves', solo.pick().label === 'hosted')

// 36. HIGH-USAGE FAST SWITCH — owner: "SHOULD GET HIGHEST PRIORITY ON HIGH
//     TRAFFIC USAGE". When the host that just failed has a healthy sibling,
//     the retry fires IMMEDIATELY (zero backoff): switching hosts outranks
//     polite waiting. Without a sibling, the normal backoff stays.
const freshPool = new UpstreamPool([fakeEntry('hA', 'host-a', 'host'), fakeEntry('hB', 'host-b', 'host')])
check('fastSwitch probe: sibling healthy → true', freshPool.hasHealthyAlternative('hA'))
freshPool.noteRateLimit('hB')
check('fastSwitch probe: only sibling cooling → false', !freshPool.hasHealthyAlternative('hA'))
freshPool.noteSuccess('hB')
check('fastSwitch probe: recovery → true again', freshPool.hasHealthyAlternative('hA'))
check('fastSwitch probe: single credential → false', !solo.hasHealthyAlternative('builtin'))

// Instant retry when fastSwitch says a sibling host is healthy: the sleep
// must NEVER fire between the 429 attempt and the host-b attempt.
let fastCalls = 0
const fastNaps: number[] = []
const fastResult = await withUpstreamRetry(
  async () => {
    fastCalls++
    if (fastCalls === 1) throw new Error('429 Too Many Requests — high usage on host-a')
    return 'from-host-b'
  },
  { pool: 'test-fast', fastSwitch: () => true, sleep: async (ms) => { fastNaps.push(ms) } }
)
check('fast switch: retry lands on other host with ZERO nap', fastResult === 'from-host-b' && fastNaps.length === 0, JSON.stringify(fastNaps))

// No sibling healthy → polite backoff preserved (regression guard).
let slowCalls = 0
const slowNaps: number[] = []
const slowResult = await withUpstreamRetry(
  async () => {
    slowCalls++
    if (slowCalls === 1) throw new Error('429 Too Many Requests')
    return 'after-backoff'
  },
  { pool: 'test-slow', fastSwitch: () => false, sleep: async (ms) => { slowNaps.push(ms) } }
)
check('no alternative: classic backoff still applies', slowResult === 'after-backoff' && slowNaps.length === 1)

// Transport failure (dead host) also fast-switches when a sibling is alive.
let deadCalls = 0
const deadNaps: number[] = []
const deadResult = await withUpstreamRetry(
  async () => {
    deadCalls++
    if (deadCalls === 1) throw new Error('fetch failed: host-a unreachable')
    return 'transport-recovered'
  },
  { pool: 'test-dead', fastSwitch: () => true, sleep: async (ms) => { deadNaps.push(ms) } }
)
check('fast switch: dead host also hands over instantly', deadResult === 'transport-recovered' && deadNaps.length === 0)

resetUpstreamBreaker()

// 37. PRIME (OLLAMA) HOST POOL — every host gets the highest-priority
//     instant-switch treatment too (owner: "ON EVERY HOST IT SHOULD GET
//     HIGHEST PRIORITY MUST GET"). Hosts come from the dashboard setting
//     `ollamaHosts` / env PRIME_NOLIMIT_BASE_URLS; busy bails + transport
//     failures cool a host and the next call lands on a sibling instantly.
resetOllamaHostPool()
process.env.PRIME_NOLIMIT_BASE_URLS = 'https://ollama-a.example.com/, https://ollama-b.example.com'
const oHosts = await ollamaHostList()
check('prime hosts: env list parsed (commas + slashes)',
  JSON.stringify(oHosts) === JSON.stringify(['https://ollama-a.example.com', 'https://ollama-b.example.com']), JSON.stringify(oHosts))
check('prime hosts: count visible for retry scaling', ollamaHostCount() === 2)
const firstOllama = pickOllamaHost(oHosts)
check('prime pool: healthy pick serves host-a first', firstOllama === 'https://ollama-a.example.com')
noteOllamaHostBusy(firstOllama) // host-a busy bail
check('prime pool: host-a busy → instant host-b', pickOllamaHost(oHosts) === 'https://ollama-b.example.com')
check('prime fastSwitch probe: sibling healthy → true', ollamaHealthyAlternative(firstOllama))
noteOllamaHostBusy('https://ollama-b.example.com') // host-b busy too
check('prime fastSwitch probe: both busy → false (backoff resumes)', !ollamaHealthyAlternative())
noteOllamaHostOk(firstOllama) // host-a recovered
check('prime pool: host-a recovered → bounces BACK', pickOllamaHost(oHosts) === firstOllama)
check('prime fastSwitch probe: recovery → true again', ollamaHealthyAlternative('https://ollama-b.example.com'))
// Single host (legacy config) must behave exactly as before.
resetOllamaHostPool()
delete process.env.PRIME_NOLIMIT_BASE_URLS
const soloOllama = await ollamaHostList()
check('prime hosts: legacy single URL still works', soloOllama.length === 1 && soloOllama[0] === soloOllama[0].replace(/\/+$/, ''))
noteOllamaHostBusy(soloOllama[0]) // real flow: failHost marks the failed host BEFORE the probe runs
check('prime fastSwitch probe: single host busy → false (no regression)', !ollamaHealthyAlternative())
noteOllamaHostOk(soloOllama[0])
check('prime pool: single host always serves', pickOllamaHost(soloOllama) === soloOllama[0] && pickOllamaHost(soloOllama) === soloOllama[0])

// 38. WEBSITE SECURITY LAYER — owner: "no ai nothing, use cloudflare antibot
//     anti ai, full security increase". Edge gate = src/proxy.ts (Next 16
//     middleware): AI-crawler/scraper/exploit-tool UA deny → 403 everywhere,
//     script UAs blocked on the website surface, honeypot scanner paths,
//     per-IP sliding-window rate limits, security headers on every response.
check('guard: GPTBot → ai', classifyBotUa('GPTBot/1.0 (+https://openai.com/gptbot)').kind === 'ai')
check('guard: ClaudeBot → ai', classifyBotUa('ClaudeBot/1.0').kind === 'ai')
check('guard: Claude-User → ai', classifyBotUa('Claude-User/4.0; research').kind === 'ai')
check('guard: CCBot → ai', classifyBotUa('CCBot/2.0 (https://commoncrawl.org/faq/)').kind === 'ai')
check('guard: Bytespider → ai', classifyBotUa('Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)').kind === 'ai')
check('guard: PerplexityBot → ai', classifyBotUa('PerplexityBot/1.0; +https://perplexity.ai/perplexitybot').kind === 'ai')
check('guard: Google-Extended → ai', classifyBotUa('Mozilla/5.0 (compatible; Google-Extended)').kind === 'ai')
check('guard: Applebot-Extended → ai', classifyBotUa('Applebot-Extended/1.0').kind === 'ai')
check('guard: meta-externalagent → ai', classifyBotUa('meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)').kind === 'ai')
check('guard: OAI-SearchBot → ai', classifyBotUa('OAI-SearchBot/1.1; +https://openai.com/searchbot').kind === 'ai')
check('guard: coze-ai → ai', classifyBotUa('coze-ai/1.0; +https://www.coze.com/crawler').kind === 'ai')
check('guard: lowercase gptbot caught (case-insensitive)', classifyBotUa('gptbot test-agent').kind === 'ai')
check('guard: SemrushBot → scraper', classifyBotUa('Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)').kind === 'scraper')
check('guard: AhrefsBot → scraper', classifyBotUa('Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)').kind === 'scraper')
check('guard: MJ12bot → scraper', classifyBotUa('Mozilla/5.0 (compatible; MJ12bot/v1.4.6; http://mj12bot.com/)').kind === 'scraper')
check('guard: sqlmap → tool', classifyBotUa('sqlmap/1.8#stable (http://sqlmap.org)').kind === 'tool')
check('guard: nikto → tool', classifyBotUa('Nikto/2.5.0').kind === 'tool')
check('guard: gobuster → tool', classifyBotUa('gobuster/3.6.0').kind === 'tool')
check('guard: empty UA → tool', classifyBotUa('').kind === 'tool' && classifyBotUa(undefined)!.blocked)
check('guard: Chrome NEVER blocked', !classifyBotUa('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36').blocked)
check('guard: anthropic-typescript SDK NEVER blocked', !classifyBotUa('anthropic-typescript/0.39.0').blocked)
check('guard: Anthropic/JS SDK NEVER blocked', !classifyBotUa('Anthropic/JS 0.30.1').blocked)
check('guard: claude-code IDE NEVER blocked', !classifyBotUa('claude-code/1.0.44 (external, cli)').blocked)
check('guard: OpenAI/NodeJS SDK NEVER blocked', !classifyBotUa('OpenAI/NodeJS/4.52.7').blocked)
check('guard: zai-node SDK NEVER blocked', !classifyBotUa('zai-node/1.0.3').blocked)
check('guard: curl passes classification (gated on website only)', !classifyBotUa('curl/8.5.0').blocked)
check('guard: script-client website gate — curl/wget/python/empty in, browsers out',
  looksLikeScriptClient('curl/8.5.0') && looksLikeScriptClient('python-requests/2.31.0') &&
  looksLikeScriptClient('wget/1.21') && looksLikeScriptClient('') &&
  !looksLikeScriptClient('Mozilla/5.0 (Windows NT 10.0) Chrome/126.0.0.0 Safari/537.36'))
check('honeypot: .env variants', honeypotHit('/.env') && honeypotHit('/.env.local') && honeypotHit('/.ENV') && honeypotHit('/%2Eenv'))
check('honeypot: .git tree', honeypotHit('/.git') && honeypotHit('/.git/config') && honeypotHit('/.git/HEAD'))
check('honeypot: wordpress/php/scanner set', honeypotHit('/wp-admin/') && honeypotHit('/wp-login.php') && honeypotHit('/xmlrpc.php') && honeypotHit('/phpMyAdmin/') && honeypotHit('/actuator/env') && honeypotHit('/swagger.json') && honeypotHit('/.well-known/ai-plugin.json') && honeypotHit('/etc/passwd'))
check('honeypot: gateway routes NEVER honeypot', !honeypotHit('/v1/messages') && !honeypotHit('/v1/messages/count_tokens') && !honeypotHit('/api/keys') && !honeypotHit('/api/settings') && !honeypotHit('/robots.txt') && !honeypotHit('/') && !honeypotHit('/?code=x'))
const lim = new SlidingWindowLimiter(3, 60_000)
const T0 = 1_700_000_000_000
check('rate-limit: 3 hits pass', lim.hit('k1', T0).allowed && lim.hit('k1', T0).allowed && lim.hit('k1', T0).allowed)
const over4 = lim.hit('k1', T0)
check('rate-limit: 4th blocked + Retry-After', !over4.allowed && over4.retryAfterSec >= 1 && over4.remaining === 0)
check('rate-limit: other IP unaffected', lim.hit('k2', T0).allowed)
check('rate-limit: window expiry restores', lim.hit('k1', T0 + 61_000).allowed)
const lim2 = new SlidingWindowLimiter(3, 60_000)
for (let i = 0; i < 3; i++) lim2.hit('hammer', T0)
const b4 = lim2.hit('hammer', T0)
const b5 = lim2.hit('hammer', T0)
check('rate-limit: hammering stays blocked + counted', !b4.allowed && !b5.allowed && b5.count === 5)
const bigLim = new SlidingWindowLimiter(1, 60_000, 10)
for (let i = 0; i < 15; i++) bigLim.hit(`ip-${i}`, T0)
check('rate-limit: memory bounded (eviction, no crash)', bigLim.size() <= 10)
const sh = securityHeaders()
check('headers: nosniff + frame DENY + HSTS', sh['x-content-type-options'] === 'nosniff' && sh['x-frame-options'] === 'DENY' && sh['strict-transport-security'].includes('max-age=31536000'))
check('headers: AI-scraper signal noai + noindex', sh['x-robots-tag'].includes('noai') && sh['x-robots-tag'].includes('noindex'))
check('headers: CSP frame-ancestors none + object-src none', sh['content-security-policy'].includes("frame-ancestors 'none'") && sh['content-security-policy'].includes("object-src 'none'"))
check('headers: permissions-policy locks sensors', sh['permissions-policy'].includes('microphone=()') && sh['permissions-policy'].includes('camera=()'))

// 39. Z.AI 3-HOST SYMMETRY — owner: "ON EVERY HOST IT SHOULD GET HIGHEST
//     PRIORITY MUST GET". host-a / host-b / host-c: EVERY host hands traffic
//     to EVERY other host with the same instant priority (B→A, B→C, C→A,
//     A→B…), and a fully healthy pool SPREADS load across all three instead
//     of pinning one — the highest-priority behavior is per-host, not just
//     the A↔B pair.
const s1 = fakeEntry('h1', 'host-a', 'host')
const s2 = fakeEntry('h2', 'host-b', 'host')
const s3 = fakeEntry('h3', 'host-c', 'host')
const pool3 = new UpstreamPool([s1, s2, s3])
for (const e of [s1, s2, s3]) e.lastUsedAt = 0
const rot4 = [pool3.pick().label, pool3.pick().label, pool3.pick().label, pool3.pick().label]
check('3-host: healthy pool rotates a→b→c→a (LRU spread)', JSON.stringify(rot4) === '["host-a","host-b","host-c","host-a"]', JSON.stringify(rot4))
pool3.noteRateLimit('h2') // host-b got high usage
const fromB = pool3.pick()
check('3-host: host-b busy → instant handoff to host-a/host-c', fromB.label === 'host-a' || fromB.label === 'host-c')
check('3-host: fastSwitch probe FROM host-b → sibling healthy', pool3.hasHealthyAlternative('h2'))
pool3.noteRateLimit('h1') // host-a busy too → only host-c left
check('3-host: a+b busy → host-c takes over (C side works too)', pool3.pick().label === 'host-c')
check('3-host: probe FROM host-c → no sibling (both cooling)', !pool3.hasHealthyAlternative('h3'))
check('3-host: all-busy pool still serves (soonest cooldown)', !!pool3.pick())
pool3.noteSuccess('h1') // host-a recovered
check('3-host: host-a recovery seen from host-c probe', pool3.hasHealthyAlternative('h3'))
check('3-host: host-a serves again', pool3.pick().label === 'host-a')
for (const e of [s2, s3]) pool3.noteSuccess(e.id)
for (const e of [s1, s2, s3]) e.lastUsedAt = 0
// Simulated clock: pick() stamps Date.now(), but same-millisecond picks tie
// on lastUsedAt, so we re-stamp each chosen entry with a strictly increasing
// value — this makes the LRU rotation deterministic (real requests are
// milliseconds-to-seconds apart, so the same tie-break never bites there).
let clock3 = 1_000
const pickRotated = (): string => {
  const c = pool3.pick()
  c.lastUsedAt = ++clock3
  return c.label
}
const six = [pickRotated(), pickRotated(), pickRotated(), pickRotated(), pickRotated(), pickRotated()]
check('3-host: full recovery → traffic spread across EVERY host again', JSON.stringify(six) === '["host-a","host-b","host-c","host-a","host-b","host-c"]', JSON.stringify(six))

// 40. STEALTH + DECOY SURFACE — owner: "ppl are reverse engineering our
//     website and getting to know how it works — obfuscate its src, add fake
//     injection so ppl can't think what happens". API responses never explain
//     internals anymore (generic denies, generic errors, no x-prime-* headers
//     unless PRIME_STREAM_META=1), and fake subsystems (edge-sync, latency
//     router, v2 API) answer recon probes instead of the real machinery.
import { streamMetaEnabled, denyBody, AUTH_INVALID_MSG, AUTH_REQUIRED_MSG, authLockedMessage } from '../src/lib/security/stealth'
import { decoyHit, decoyResponse, noteDecoyHit, resetDecoyTripwire } from '../src/lib/security/decoy'

const metaWas = process.env.PRIME_STREAM_META
delete process.env.PRIME_STREAM_META
check('stealth: stream meta OFF by default', !streamMetaEnabled())
process.env.PRIME_STREAM_META = '1'
check('stealth: PRIME_STREAM_META=1 → owner debug mode', streamMetaEnabled())
if (metaWas === undefined) delete process.env.PRIME_STREAM_META
else process.env.PRIME_STREAM_META = metaWas

const leakWords = ['prime', 'gateway', 'bot', 'security', 'guard', 'protect']
check('stealth: deny bodies are anonymous', denyBody(403) === 'Not found.\n' && denyBody(429).startsWith('Too many requests.') && denyBody(413).startsWith('Payload too large.'))
check('stealth: deny bodies leak zero keywords', !leakWords.some((w) => denyBody(403).toLowerCase().includes(w) || denyBody(429).toLowerCase().includes(w)))
check('stealth: auth messages name no product/dashboard', AUTH_INVALID_MSG === 'Invalid credentials.' && AUTH_REQUIRED_MSG === 'Authentication required.' && !authLockedMessage().match(/gateway|dashboard|key|prime/i))

check('decoy: recon paths match', decoyHit('/api/_internal/config') && decoyHit('/api/v2/messages') && decoyHit('/api/v2/chat/completions') && decoyHit('/debug/vars') && decoyHit('/internal/metrics') && decoyHit('/api/gateway/status/') && decoyHit('/API/V2/MESSAGES'))
check('decoy: real routes NEVER decoy', !decoyHit('/v1/messages') && !decoyHit('/api/keys') && !decoyHit('/api/logs') && !decoyHit('/api/settings') && !decoyHit('/'))
for (const p of ['/api/_internal/config', '/api/_internal/telemetry', '/api/v2/messages', '/api/gateway/status', '/debug/vars', '/api/admin/config']) {
  const r = decoyResponse(p)
  const text = JSON.stringify(await r.json())
  const clean = !['sk-gw', 'z.ai', 'glm', 'deepseek', 'claude', 'anthropic', 'ollama', 'prime'].some((t) => text.toLowerCase().includes(t))
  check(`decoy: ${p} serves fabricated payload, zero real tokens (HTTP ${r.status})`, clean && (r.status === 200 || r.status === 401), text.slice(0, 80))
}
resetDecoyTripwire()
check('decoy: 4 probes stay fed (not locked)', !noteDecoyHit('scan-ip').locked && !noteDecoyHit('scan-ip').locked && !noteDecoyHit('scan-ip').locked && !noteDecoyHit('scan-ip').locked)
check('decoy: 5th probe trips the lockout', noteDecoyHit('scan-ip').locked)
check('decoy: locked ip keeps getting locked', noteDecoyHit('scan-ip').locked)
check('decoy: other ips unaffected', !noteDecoyHit('victim-ip').locked)
resetDecoyTripwire()

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
