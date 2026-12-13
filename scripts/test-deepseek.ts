/**
 * Unit tests for the DeepSeek access layer (no network needed):
 *   bun run scripts/test-deepseek.ts
 */
import {
  detectMode,
  flattenDsPrompt,
  newDsParseState,
  parseDsLine,
  solvePoW,
} from '../src/lib/relay/deepseek'
import { PRIME_MODELS, failoverChain, resolvePrimeModel, providerOf } from '../src/lib/relay/models'

let passed = 0
let failed = 0
function check(name: string, cond: boolean) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

async function main() {
  console.log('== token mode detection')
  check('sk- prefix → official API mode', detectMode('sk-abc123def456') === 'official')
  check('eyJ… prefix → web userToken mode', detectMode('eyJhbGciOiJIUzUxMiJ9.payload.sig') === 'web')

  console.log('== catalog (simple by design)')
  check('catalog has exactly 5 models', PRIME_MODELS.length === 5)
  check('glm-5.3 is the default for unknown names', resolvePrimeModel('claude-sonnet-x').id === 'glm-5.3')
  check('legacy prime-v1 still resolves (glm-5.3)', resolvePrimeModel('prime-v1').id === 'glm-5.3')
  check('legacy prime-v1-stable resolves (glm-5.2)', resolvePrimeModel('prime-v1-stable').id === 'glm-5.2')
  check('legacy prime-v1-fast resolves (glm-5.3-flash)', resolvePrimeModel('prime-v1-fast').id === 'glm-5.3-flash')
  check('direct ids resolve: glm-5.2 / glm-5.3-flash', resolvePrimeModel('GLM-5.2').id === 'glm-5.2' && resolvePrimeModel('glm-5.3-flash').id === 'glm-5.3-flash')
  check('deepseek ids resolve', resolvePrimeModel('deepseek-chat').id === 'deepseek-chat' && resolvePrimeModel('deepseek-reasoner').id === 'deepseek-reasoner')
  check('deepseek-reasoner has thinking enabled', resolvePrimeModel('deepseek-reasoner').thinking === true)

  console.log('== failover chains stay inside a provider')
  const glmChain = failoverChain(resolvePrimeModel('glm-5.3'))
  check('glm chain = requested + the other two glm tiers', glmChain.length === 3 && glmChain.every((m) => providerOf(m) === 'glm'))
  check('glm chain order: 5.3 → 5.2 → 5.3-flash', glmChain.map((m) => m.id).join(',') === 'glm-5.3,glm-5.2,glm-5.3-flash')
  const dsChain = failoverChain(resolvePrimeModel('deepseek-chat'))
  check('deepseek chain = itself only (never crosses to glm)', dsChain.length === 1 && dsChain[0].id === 'deepseek-chat')

  console.log('== message flattening (DeepSeek native template)')
  {
    const p = flattenDsPrompt([
      { role: 'system', content: 'You are a gateway.' },
      { role: 'user', content: 'hello' },
    ])
    check(
      'system+user → BOS/System/User/Assistant template',
      p === '<｜begin▁of▁sentence｜><｜System｜>You are a gateway.<｜end▁of▁instructions｜><｜User｜>hello<｜Assistant｜>'
    )
    const p2 = flattenDsPrompt([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello there' },
      { role: 'user', content: 'bye' },
    ])
    check(
      'assistant turns close with EOS, trailing Assistant opener present',
      p2 ===
        '<｜begin▁of▁sentence｜><｜User｜>hi<｜Assistant｜>hello there<｜end▁of▁sentence｜><｜User｜>bye<｜Assistant｜>'
    )
    const p3 = flattenDsPrompt([
      { role: 'user', content: [{ type: 'text', text: 'part1' }, { type: 'text', text: 'part2' }] },
    ])
    check('content parts join into the user turn', p3.includes('<｜User｜>part1 part2'))
    const p4 = flattenDsPrompt([
      { role: 'user', content: 'q' },
      { role: 'tool', content: 'tool output here' },
    ])
    check('tool results ride as Tool markers', p4.includes('<｜Tool｜>tool output here<｜end▁of▁toolresults｜>'))
    const p5 = flattenDsPrompt([{ role: 'assistant', content: 'final' }])
    check('assistant-final prompt has no trailing opener', !p5.endsWith('<｜Assistant｜>'))
  }

  console.log('== web SSE patch protocol parser')
  {
    const st = newDsParseState()
    check('metadata envelope skipped', parseDsLine('data: {"v":{"response":{"id":1}}}', st) === null)
    const t1 = parseDsLine('data: {"p":"response/thinking_content","v":"think"}', st)
    check('thinking path → thinking delta + bucket switch', !!t1?.thinking && st.bucket === 'thinking')
    const t2 = parseDsLine('data: {"o":"APPEND","v":" more"}', st)
    check('APPEND continuation lands in the current bucket', !!t2?.thinking && st.thinking === 'think more')
    const c1 = parseDsLine('data: {"p":"response/content","o":"APPEND","v":"answer"}', st)
    check('content path → content delta', !!c1?.content && st.bucket === 'content')
    const c2 = parseDsLine('data: {"v":"!"}', st)
    check('bare-v continuation appends to content', !!c2?.content && st.content === 'answer!')
    check(
      'status FINISHED recorded, no delta emitted',
      parseDsLine('data: {"p":"response/status","v":"FINISHED"}', st) === null && st.finished
    )
    const st2 = newDsParseState()
    parseDsLine('event: toast', st2)
    parseDsLine('data: {"v":"您当前版本过低" }', st2)
    check('toast event captured as error text', st2.toast.includes('版本') || st2.toast.length > 0)
    const st3 = newDsParseState()
    parseDsLine('data: [DONE]', st3)
    check('[DONE] ignored', st3.content === '' && !st3.finished)
  }

  console.log('== PoW wasm solver (DeepSeek\u2019s own module)')
  {
    try {
      // Golden test: real challenge values captured from the actual web client.
      // The wasm is the SAME code the browser runs — the known answer proves
      // our ABI usage + answer extraction are byte-perfect. (Synthetic fake
      // challenges intentionally return "no solution" — the wasm validates
      // the challenge domain, so they are NOT a valid test input.)
      const answer = await solvePoW(
        'b0000b22959bad0cc1ecbbfa07f97191b20332fa10d7341ff9c7ba6e7ed927f1',
        'dde3ed472be5a2494ee0_1777057596443_',
        144000
      )
      check('golden challenge → known correct answer 58033', answer === 58033)
      const again = await solvePoW(
        'b0000b22959bad0cc1ecbbfa07f97191b20332fa10d7341ff9c7ba6e7ed927f1',
        'dde3ed472be5a2494ee0_1777057596443_',
        144000
      )
      check('solver is deterministic', again === answer)
    } catch (e) {
      check(`PoW solver ran (${e instanceof Error ? e.message.slice(0, 60) : 'error'})`, false)
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()
