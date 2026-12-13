/**
 * Unit tests for the upstream credential rotation pool (no network needed):
 *   bun run scripts/test-credentials.ts
 */
import { UpstreamPool, parseOwnerKeyLines, type CredentialHealth } from '../src/lib/relay/ai'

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

function mkEntry(
  id: string,
  opts: { client?: unknown; apiKey?: string | null } = {}
): ConstructorParameters<typeof UpstreamPool>[0][number] {
  // client: undefined → healthy anonymous client; explicit null → broken.
  const client = (opts.client === undefined ? {} : opts.client) as InstanceType<
    typeof import('z-ai-web-dev-sdk').default
  >
  return {
    id,
    label: id,
    kind: id === 'builtin' ? 'hosted' : 'owner',
    apiKey: opts.apiKey ?? `sk-${id}-secret-key`,
    client,
    clientError: client === null ? 'no client' : null,
    cooldownUntil: 0,
    failures: [],
    authCoolUntil: 0,
    lastUsedAt: 0,
  }
}

async function main() {
  console.log('== parseOwnerKeyLines')
  {
    const parsed = parseOwnerKeyLines('sk-aaaa1111\nsk-bbbb2222|https://alt.example.com\n\n  \nsk-cccc3333')
    check('parses plain + pipe lines, skips blanks', parsed.length === 3)
    check('pipe line keeps baseUrl', parsed[1].baseUrl === 'https://alt.example.com' && parsed[1].apiKey === 'sk-bbbb2222')
    check('plain lines have null baseUrl', parsed[0].baseUrl === null && parsed[2].baseUrl === null)

    const garbage = parseOwnerKeyLines('short\nhas space in key\nsk-valid9999')
    check('garbage lines skipped, valid kept', garbage.length === 1 && garbage[0].apiKey === 'sk-valid9999')
    check('null/empty input → empty', parseOwnerKeyLines(null).length === 0 && parseOwnerKeyLines('').length === 0)
  }

  console.log('== rotation: least-recently-used across healthy credentials')
  {
    const pool = new UpstreamPool([mkEntry('builtin'), mkEntry('owner-1'), mkEntry('owner-2')])
    const picks: string[] = []
    for (let i = 0; i < 6; i++) {
      picks.push(pool.pick().id)
      await new Promise((r) => setTimeout(r, 2)) // distinct lastUsedAt stamps → deterministic LRU
    }
    check(
      'round-robins across all healthy credentials',
      picks[0] === 'builtin' && picks[1] === 'owner-1' && picks[2] === 'owner-2' && picks[3] === 'builtin'
    )
    check('pool size reported', pool.size === 3)
  }

  console.log('== 429 → cooldown → instant shift to the next credential')
  {
    const pool = new UpstreamPool([mkEntry('builtin'), mkEntry('owner-1')])
    const first = pool.pick() // builtin (LRU tie → stable order)
    pool.noteRateLimit(first.id)
    const h = pool.health().find((c) => c.id === first.id)!
    check('rate-limited credential reports cooling', !h.healthy && h.cooldownMs > 0 && h.recentRateLimits === 1)
    const second = pool.pick()
    check('next pick SHIFTS to the healthy credential', second.id !== first.id)
    pool.noteSuccess(first.id)
    const h2 = pool.health().find((c) => c.id === first.id)!
    check('success clears cooldown', h2.healthy && h2.cooldownMs === 0 && h2.recentRateLimits === 0)
  }

  console.log('== high usage (repeated 429s) → extended cooldown')
  {
    const pool = new UpstreamPool([mkEntry('builtin'), mkEntry('owner-1')])
    for (let i = 0; i < 4; i++) pool.noteRateLimit('owner-1')
    const h = pool.health().find((c) => c.id === 'owner-1')!
    check('4×429 within window → high-usage cooldown (~20s)', !h.healthy && h.cooldownMs > 15_000 && h.cooldownMs <= 20_000)
    check('high-usage credential loses rotation while healthy one exists', pool.pick().id !== 'owner-1')
  }

  console.log('== auth failure (revoked key) → long cooldown')
  {
    const pool = new UpstreamPool([mkEntry('builtin'), mkEntry('owner-1')])
    pool.noteAuthFailure('owner-1')
    const h = pool.health().find((c) => c.id === 'owner-1')!
    check('auth-failed credential cools ~60s', !h.healthy && h.cooldownMs > 50_000)
    check('auth-failed credential skipped in rotation', pool.pick().id !== 'owner-1')
    pool.noteSuccess('owner-1')
    check('success restores it', pool.health().find((c) => c.id === 'owner-1')!.healthy)
  }

  console.log('== broken client never picked while alternatives exist')
  {
    const pool = new UpstreamPool([mkEntry('builtin', { client: null }), mkEntry('owner-1')])
    for (let i = 0; i < 4; i++) check(`pick ${i + 1} skips clientless credential`, pool.pick().id === 'owner-1')
  }

  console.log('== every credential cooling → still returns one (best effort)')
  {
    const pool = new UpstreamPool([mkEntry('builtin'), mkEntry('owner-1')])
    pool.noteRateLimit('builtin')
    pool.noteRateLimit('owner-1')
    const picked = pool.pick()
    check('all-cooling pool still yields a credential', picked.id === 'builtin' || picked.id === 'owner-1')
    check('health lists both as cooling', pool.health().every((c: CredentialHealth) => !c.healthy))
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()
