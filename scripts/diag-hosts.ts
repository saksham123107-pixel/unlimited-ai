// Diagnostic: build the upstream pool and show its health (used to verify
// the Z.ai host A/B pool wiring). Optionally save a temp hosts list first.
//   bun scripts/diag-hosts.ts            → just show pool health
//   bun scripts/diag-hosts.ts --set URL1,URL2 → save hosts, show, KEEP them
//   bun scripts/diag-hosts.ts --probe URL1,URL2 → save, show, then REMOVE
import { db } from '../src/lib/db'
import { getUpstreamPool } from '../src/lib/relay/ai'

async function main() {
  const arg = process.argv[2]
  const hosts = process.argv[3] ?? ''

  if ((arg === '--set' || arg === '--probe') && hosts) {
    await db.setting.upsert({
      where: { key: 'upstreamHosts' },
      update: { value: hosts },
      create: { key: 'upstreamHosts', value: hosts },
    })
    console.log(`saved upstreamHosts: ${hosts}`)
  }

  const pool = await getUpstreamPool()
  for (const h of pool.health()) {
    console.log(
      `${h.healthy ? '✓' : '✗'} ${h.id} label=${h.label} kind=${h.kind} masked=${h.masked} cool=${h.cooldownMs}ms 429s=${h.recentRateLimits}`
    )
  }

  if (arg === '--probe') {
    await db.setting.deleteMany({ where: { key: 'upstreamHosts' } })
    console.log('removed upstreamHosts (clean state restored)')
  }
  await db.$disconnect()
}

main()
