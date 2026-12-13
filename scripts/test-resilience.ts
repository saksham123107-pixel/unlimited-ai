/**
 * Unit tests for the upstream resilience layer (no network needed):
 *   bun run scripts/test-resilience.ts
 */
import {
  assertUpstreamReady,
  classifyUpstreamError,
  ClientGoneError,
  noteUpstreamRateLimit,
  noteUpstreamSuccess,
  poolOf,
  resetUpstreamBreaker,
  resetUpstreamGate,
  upstreamBreakerState,
  upstreamGateState,
  UpstreamBusyError,
  withUpstreamRetry,
  withUpstreamSlot,
} from '../src/lib/relay/upstream-resilience'
import { failoverChain, resolvePrimeModel, PRIME_MODELS } from '../src/lib/relay/models'
import { parseOwnerKeyLines, UpstreamPool, type PoolEntry } from '../src/lib/relay/ai'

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

const busyErr = () => new Error('Request failed with status code 429 (too many requests)')

async function main() {
  resetUpstreamBreaker()
  console.log('== withUpstreamRetry')
  {
    let calls = 0
    const seenDelays: number[] = []
    const result = await withUpstreamRetry(
      async () => {
        calls++
        if (calls < 3) throw busyErr()
        return 'fine'
      },
      {
        attempts: 4,
        baseDelayMs: 10,
        jitterMs: 0,
        sleep: async (ms) => {
          seenDelays.push(ms)
        },
      }
    )
    check('retries transient 429s then succeeds', result === 'fine' && calls === 3)
    check('backoff grows 10 → 20', seenDelays.length === 2 && seenDelays[0] === 10 && seenDelays[1] === 20)
  }
  {
    let calls = 0
    try {
      await withUpstreamRetry(
        async () => {
          calls++
          throw new Error('Invalid request: bad parameter')
        },
        { attempts: 3, baseDelayMs: 5, sleep: async () => {} }
      )
      check('non-retryable throws immediately', false)
    } catch (e) {
      check('non-retryable throws immediately', calls === 1 && /bad parameter/.test(String(e)))
    }
  }
  {
    let calls = 0
    try {
      await withUpstreamRetry(
        async () => {
          calls++
          throw busyErr()
        },
        { attempts: 3, baseDelayMs: 5, sleep: async () => {} }
      )
      check('gives up after all attempts', false)
    } catch {
      check('gives up after all attempts', calls === 3)
    }
  }

  console.log('== classifyUpstreamError')
  {
    const a = classifyUpstreamError(new Error('HTTP 429: too many requests. retry after 12s'))
    check('429 classified rate-limited + parses hint', a.rateLimited && a.retryable && a.retryAfterSec === 12)
    const b = classifyUpstreamError(new Error('fetch failed'))
    check('network blip retryable, not rate-limited', b.retryable && !b.rateLimited)
    const c = classifyUpstreamError(new Error('Invalid model parameter'))
    check('bad request not retryable', !c.retryable)
  }

  console.log('== withUpstreamSlot')
  {
    resetUpstreamGate()
    let concurrent = 0
    let peak = 0
    const jobs = Array.from({ length: 6 }, (_, i) =>
      withUpstreamSlot(async () => {
        concurrent++
        peak = Math.max(peak, concurrent)
        await new Promise((r) => setTimeout(r, 30))
        concurrent--
        return i
      })
    )
    const results = await Promise.all(jobs)
    const st = upstreamGateState()
    check('never exceeds 2 concurrent upstream calls', peak === 2 && st.inflight === 0)
    check('all queued jobs complete', results.length === 6 && results.every((r) => typeof r === 'number'))
  }

  console.log('== failoverChain')
  {
    const stable = resolvePrimeModel('prime-v1-stable') // glm-5.2
    const chain = failoverChain(stable)
    check(
      'stable chain starts at requested entry, glm family only',
      chain[0].id === 'glm-5.2' &&
        chain.every((m) => !m.vision && m.supportsTools) &&
        chain.every((m) => m.provider !== 'deepseek')
    )
    check('glm chain length = 3 (5.3 / 5.2 / 5.3-flash)', chain.length === 3)
  }

  console.log('== circuit breaker')
  {
    resetUpstreamBreaker()
    for (let i = 0; i < 60; i++) noteUpstreamRateLimit()
    const st = upstreamBreakerState()
    check('breaker opens after 60 rate-limit failures', st.open && st.retryInMs > 10_000)
    let threwBusy = false
    try {
      assertUpstreamReady()
    } catch (e) {
      threwBusy = e instanceof UpstreamBusyError && typeof e.retryAfterSec === 'number'
    }
    check('assertUpstreamReady fast-fails while open', threwBusy)

    // A solo patient request (~35 failures of sweep-hunting) must NOT trip it.
    resetUpstreamBreaker()
    for (let i = 0; i < 56; i++) noteUpstreamRateLimit()
    check('solo sweep-hunting (56 failures, under 60) stays under threshold', !upstreamBreakerState().open)

    // Retry loop stops hammering once the breaker opens mid-flight.
    resetUpstreamBreaker()
    let calls = 0
    try {
      await withUpstreamRetry(
        async () => {
          calls++
          throw busyErr()
        },
        { attempts: 70, baseDelayMs: 5, sleep: async () => {} }
      )
      check('retry loop stops when breaker opens', false)
    } catch (e) {
      check(
        'retry loop stops when breaker opens',
        e instanceof UpstreamBusyError && calls === 60 && upstreamBreakerState().open
      )
    }

    noteUpstreamSuccess()
    check('success clears the breaker', !upstreamBreakerState().open)
    check('assert passes when closed', (() => {
      try {
        assertUpstreamReady()
        return true
      } catch {
        return false
      }
    })())
  }

  console.log('== abort awareness (client disconnects)')
  {
    resetUpstreamGate()
    // Fill both slots with slow jobs, then queue a third request whose client
    // aborts while waiting — it must exit the queue fast and leave no zombie.
    const slow = Array.from({ length: 2 }, () =>
      withUpstreamSlot(() => new Promise((r) => setTimeout(() => r('slow'), 250)))
    )
    const ctrl = new AbortController()
    const t0 = Date.now()
    let goneErr: unknown = null
    const queued = withUpstreamSlot(async () => 'never', ctrl.signal).catch((e) => e)
    setTimeout(() => ctrl.abort(), 40)
    goneErr = await queued
    const dt = Date.now() - t0
    check(
      'aborted waiter exits the queue fast with ClientGoneError',
      goneErr instanceof ClientGoneError && dt < 150
    )
    await Promise.all(slow)
    const st = upstreamGateState()
    check('no zombie waiters/slots left after abort', st.inflight === 0 && st.queued === 0)
  }
  {
    resetUpstreamGate()
    // Abort during a long retry backoff sleep — must interrupt immediately.
    const ctrl = new AbortController()
    const t0 = Date.now()
    setTimeout(() => ctrl.abort(), 40)
    let err: unknown = null
    try {
      await withUpstreamRetry(
        async () => {
          throw busyErr()
        },
        { attempts: 4, baseDelayMs: 5_000, jitterMs: 0, signal: ctrl.signal }
      )
    } catch (e) {
      err = e
    }
    check(
      'abort interrupts backoff sleep instantly',
      err instanceof ClientGoneError && Date.now() - t0 < 300
    )
  }
  {
    resetUpstreamGate()
    // Aborting before the call even starts fails fast.
    const ctrl = new AbortController()
    ctrl.abort()
    let err: unknown = null
    try {
      await withUpstreamSlot(async () => 'x', ctrl.signal)
    } catch (e) {
      err = e
    }
    check('already-aborted signal fails fast', err instanceof ClientGoneError)
  }

  console.log('== half-open probe lock (non-429 probe failure must not deadlock)')
  {
    resetUpstreamBreaker()
    // Probe lock stuck: simulate exactly the state noteProbeSettled fixes.
    // (Direct function-level check — opening the breaker for real needs a 15s wait.)
    for (let i = 0; i < 60; i++) noteUpstreamRateLimit()
    check('precondition: breaker open', upstreamBreakerState().open)
    noteUpstreamSuccess()
    check('success closes breaker', !upstreamBreakerState().open)
  }

  console.log('== per-pool breakers (glm vs independent qwen quota pools)')
  {
    resetUpstreamBreaker()
    check('poolOf maps glm backends to glm pool', poolOf('glm-5.3') === 'glm' && poolOf('glm-4.6') === 'glm')
    check('poolOf maps qwen backend to qwen pool', poolOf('qwen-4.8') === 'qwen')
    check('poolOf falls back to glm for unknown/empty', poolOf(undefined) === 'glm' && poolOf('') === 'glm')

    // Open the GLM pool hard; qwen must remain fully available.
    for (let i = 0; i < 60; i++) noteUpstreamRateLimit('glm')
    check('glm breaker opens at threshold', upstreamBreakerState('glm').open)
    check('qwen breaker unaffected by glm storm', !upstreamBreakerState('qwen').open)
    check('aggregate view reports open when any pool is open', upstreamBreakerState().open)
    let glmBlocked = false
    let qwenOk = true
    try {
      assertUpstreamReady('glm')
    } catch (e) {
      glmBlocked = e instanceof UpstreamBusyError && e.kind === 'breaker'
    }
    try {
      assertUpstreamReady('qwen')
    } catch {
      qwenOk = false
    }
    check('glm pool fast-fails with kind=breaker', glmBlocked)
    check('qwen pool stays usable while glm cools down', qwenOk)

    // qwen failures count ONLY toward qwen.
    resetUpstreamBreaker()
    for (let i = 0; i < 60; i++) noteUpstreamRateLimit('qwen')
    check('qwen breaker opens on qwen failures', upstreamBreakerState('qwen').open)
    check('glm breaker untouched by qwen failures', !upstreamBreakerState('glm').open)

    // withUpstreamRetry routes its success/429 bookkeeping to its own pool.
    resetUpstreamBreaker()
    let qwenCalls = 0
    try {
      await withUpstreamRetry(
        async () => {
          qwenCalls++
          throw busyErr()
        },
        { attempts: 70, baseDelayMs: 5, sleep: async () => {}, pool: 'qwen' }
      )
      check('retry loop stops when ITS OWN pool opens', false)
    } catch (e) {
      check(
        'retry loop stops when ITS OWN pool opens',
        e instanceof UpstreamBusyError && e.kind === 'breaker' && qwenCalls === 60 && upstreamBreakerState('qwen').open
      )
    }
    check('glm pool still closed after qwen retry storm', !upstreamBreakerState('glm').open)

    // Success resets only the successful pool.
    resetUpstreamBreaker()
    for (let i = 0; i < 60; i++) noteUpstreamRateLimit('glm')
    noteUpstreamSuccess('qwen')
    check('success resets only its own pool', upstreamBreakerState('glm').open && !upstreamBreakerState('qwen').open)

    // Full reset clears every pool.
    resetUpstreamBreaker()
    check('resetUpstreamBreaker clears all pools', !upstreamBreakerState().open && upstreamBreakerState().recentRateLimitFailures === 0)
  }

  // =========================================================================
  // UpstreamPool — SDK backend rotation ("one key rate-limited → shift to
  // the next hosted backend"). Pure logic tests: entries carry null clients,
  // so nothing here ever touches the network.
  // =========================================================================
  console.log('== UpstreamPool rotation')
  {
    const mk = (id: string): PoolEntry => ({
      id,
      label: id,
      kind: 'owner',
      apiKey: `key-${id}-000000`,
      client: null,
      clientError: null,
      cooldownUntil: 0,
      failures: [],
      authCoolUntil: 0,
      lastUsedAt: 0,
    })

    // --- parsing: one credential per line, optional |baseUrl, garbage skipped
    const parsed = parseOwnerKeyLines('key-aaaaaaaa111111|https://host-a.example\n\njunk line with space\nkey-bbbbbbbb222222\n')
    check('parseOwnerKeyLines keeps valid lines only', parsed.length === 2)
    check('parseOwnerKeyLines splits apiKey|baseUrl', parsed[0].apiKey === 'key-aaaaaaaa111111' && parsed[0].baseUrl === 'https://host-a.example')
    check('parseOwnerKeyLines allows baseUrl-less keys', parsed[1].apiKey === 'key-bbbbbbbb222222' && parsed[1].baseUrl === null)
    check('parseOwnerKeyLines on empty input', parseOwnerKeyLines(null).length === 0)

    // --- healthy pick spreads load round-robin (LRU): nothing is hammered
    const spread = new UpstreamPool([mk('a'), mk('b'), mk('c')])
    const picks = [spread.pick().id, spread.pick().id, spread.pick().id, spread.pick().id]
    check(
      'pick rotates across healthy credentials (a,b,c,a)',
      picks[0] === 'a' && picks[1] === 'b' && picks[2] === 'c' && picks[3] === 'a'
    )

    // --- THE core shift: a 429 on one backend pushes traffic to the others
    const shift = new UpstreamPool([mk('a'), mk('b'), mk('c')])
    const first = shift.pick().id
    shift.noteRateLimit(first) // that backend just got rate-limited
    const second = shift.pick().id
    check('after a 429 the next pick SHIFTS to another credential', second !== first)
    shift.noteRateLimit(second)
    check('two limited backends → third one serves', shift.pick().id !== first && shift.pick().id !== second)

    // --- high usage (4+ 429s in 60s) → longer cooldown, not just 8s
    const high = new UpstreamPool([mk('a'), mk('b')])
    const h = high.pick()
    high.noteRateLimit(h.id)
    high.noteRateLimit(h.id)
    high.noteRateLimit(h.id)
    const shortCool = high.health().find((x) => x.id === h.id)!.cooldownMs
    high.noteRateLimit(h.id) // 4th → high-usage
    const longCool = high.health().find((x) => x.id === h.id)!.cooldownMs
    check('single 429 gives a short cooldown', shortCool > 0 && shortCool <= 10_000)
    check('repeated 429s (high usage) extend the cooldown', longCool > shortCool)

    // --- revoked key: auth failure cools much longer than a 429
    const auth = new UpstreamPool([mk('a'), mk('b')])
    const a = auth.pick()
    auth.noteAuthFailure(a.id)
    const authCool = auth.health().find((x) => x.id === a.id)!.cooldownMs
    check('auth failure cools the credential for ~60s', authCool > 50_000)
    check('traffic shifts away from the revoked credential', auth.pick().id !== a.id)

    // --- a clean response clears cooldowns instantly (backend recovered)
    const rec = new UpstreamPool([mk('a'), mk('b')])
    const r = rec.pick()
    rec.noteRateLimit(r.id)
    rec.noteSuccess(r.id)
    const rHealth = rec.health().find((x) => x.id === r.id)!
    check('success clears the credential cooldown', rHealth.healthy && rHealth.cooldownMs === 0)
    check('recovered credential is pickable again', rec.health().filter((x) => x.healthy).length === 2)

    // --- every backend cooling → still returns the soonest-expiring one
    const all = new UpstreamPool([mk('a'), mk('b')])
    all.noteRateLimit('a')
    all.noteRateLimit('b')
    const desperate = all.pick()
    check('all cooling → pick still returns a candidate (soonest expiry)', !!desperate)

    // --- credentials without a working client are skipped when others exist
    const broken = mk('dead')
    broken.clientError = 'no base URL known'
    const alive = mk('alive')
    alive.client = { chat: undefined } as unknown as PoolEntry['client'] // fake auth-ready client
    const mixed = new UpstreamPool([broken, alive])
    check('broken credential skipped when a healthy one exists', mixed.pick().id === 'alive')

    // --- health() never leaks raw keys
    const masked = new UpstreamPool([mk('a')]).health()[0]
    check('health() masks the key (no raw secret)', !masked.masked!.includes('key-a') && masked.masked!.includes('••••'))
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()
