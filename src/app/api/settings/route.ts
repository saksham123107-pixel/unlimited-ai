import { db } from '@/lib/db'
import { requireSession } from '@/lib/owner-auth'
import { getUpstreamPool } from '@/lib/relay/ai'

export const dynamic = 'force-dynamic'

const SETTING_KEY = 'publicBaseUrl'
const SETTING_UPSTREAM_KEY = 'upstreamApiKey'
const SETTING_UPSTREAM_BASE = 'upstreamBaseUrl'
const SETTING_UPSTREAM_KEYS = 'upstreamApiKeys'
const SETTING_UPSTREAM_HOSTS = 'upstreamHosts'
const SETTING_OLLAMA_HOSTS = 'ollamaHosts'
const SETTING_DEEPSEEK_TOKEN = 'deepseekToken'

function sanitize(url: string): string | null {
  const trimmed = (url || '').trim().replace(/\/+$/, '')
  if (!trimmed) return null
  if (!/^https?:\/\//i.test(trimmed)) return null
  if (trimmed.length > 300) return null
  return trimmed
}

async function getSetting(key: string): Promise<string | null> {
  const row = await db.setting.findUnique({ where: { key } })
  return row?.value ?? null
}

/** Never send the raw upstream key to the client — only a masked preview. */
function maskSecret(secret: string): string {
  if (secret.length <= 8) return '••••'
  return `${secret.slice(0, 3)}••••••••${secret.slice(-4)}`
}

/**
 * Dashboard settings. Requires an owner session.
 * GET  → { baseUrl, upstream: { set, masked, baseUrl, keys[], hosts, pool[] } }
 * POST → { baseUrl?, upstreamApiKey?, upstreamBaseUrl?, upstreamApiKeys?,
 *          upstreamHosts? }
 *        (empty string clears that setting; upstreamApiKeys is one key per
 *        line, optionally `apiKey|baseUrl`; upstreamHosts is one Z.ai host
 *        URL per line — host-a/host-b load pool)
 */
export async function GET() {
  const guard = await requireSession()
  if (guard) return guard

  const row = await db.setting.findUnique({ where: { key: SETTING_KEY } })
  const upstreamKey = (await getSetting(SETTING_UPSTREAM_KEY)) ?? ''
  const upstreamBase = await getSetting(SETTING_UPSTREAM_BASE)
  const upstreamKeys = (await getSetting(SETTING_UPSTREAM_KEYS)) ?? ''
  const upstreamHosts = (await getSetting(SETTING_UPSTREAM_HOSTS)) ?? ''
  const ollamaHosts = (await getSetting(SETTING_OLLAMA_HOSTS)) ?? ''
  const deepseekToken = ((await getSetting(SETTING_DEEPSEEK_TOKEN)) ?? '').trim()

  // Rotation pool health (hosted credential + owner keys).
  let pool: Array<{
    id: string
    label: string
    kind: string
    masked: string | null
    healthy: boolean
    cooldownMs: number
    recentRateLimits: number
  }> = []
  try {
    const p = await getUpstreamPool()
    pool = p.health().map((h) => ({
      id: h.id,
      label: h.label,
      kind: h.kind,
      masked: h.masked,
      healthy: h.healthy,
      cooldownMs: h.cooldownMs,
      recentRateLimits: h.recentRateLimits,
    }))
  } catch {
    // settings page must never break because of pool construction
  }

  const keyCount = upstreamKeys.split(/\r?\n/).filter((l) => l.trim().length >= 8).length
  const hostsCount = upstreamHosts.split(/[\r\n,]+/).filter((l) => /^https?:\/\//i.test(l.trim())).length
  const ollamaHostsCount = ollamaHosts.split(/[\r\n,]+/).filter((l) => /^https?:\/\//i.test(l.trim())).length

  // DeepSeek mode preview (sk-… = official API, else web userToken).
  const deepseekMode = deepseekToken.startsWith('sk-') ? 'official' : deepseekToken ? 'web' : null

  return Response.json({
    baseUrl: row?.value ?? null,
    upstream: {
      set: upstreamKey.trim().length > 0,
      masked: upstreamKey.trim() ? maskSecret(upstreamKey.trim()) : null,
      baseUrl: upstreamBase,
      keysCount: keyCount,
      hosts: upstreamHosts,
      hostsCount,
      ollamaHosts,
      ollamaHostsCount,
      pool,
    },
    deepseek: {
      set: deepseekToken.length > 0,
      masked: deepseekToken ? maskSecret(deepseekToken) : null,
      mode: deepseekMode,
    },
  })
}

export async function POST(req: Request) {
  const guard = await requireSession()
  if (guard) return guard

  let payload: {
    baseUrl?: string
    upstreamApiKey?: string
    upstreamBaseUrl?: string
    upstreamApiKeys?: string
    upstreamHosts?: string
    ollamaHosts?: string
    deepseekToken?: string
  }
  try {
    payload = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const errors: string[] = []
  const out: Record<string, unknown> = {}

  // ---- public base URL (tunnel) ----
  if (payload.baseUrl !== undefined) {
    const raw = payload.baseUrl ?? ''
    if (!raw.trim()) {
      await db.setting.deleteMany({ where: { key: SETTING_KEY } })
      out.baseUrl = null
    } else {
      const clean = sanitize(raw)
      if (!clean) {
        errors.push('Base URL must start with http:// or https:// and be under 300 characters.')
      } else {
        await db.setting.upsert({
          where: { key: SETTING_KEY },
          update: { value: clean },
          create: { key: SETTING_KEY, value: clean },
        })
        out.baseUrl = clean
      }
    }
  }

  // ---- upstream API key (manual, owner-provided) ----
  if (payload.upstreamApiKey !== undefined) {
    const raw = (payload.upstreamApiKey ?? '').trim()
    if (!raw) {
      // Empty string = clear the manual key → fall back to the built-in config.
      await db.setting.deleteMany({ where: { key: SETTING_UPSTREAM_KEY } })
      out.upstream = { ...(out.upstream as object | undefined), set: false, masked: null }
    } else if (raw.length < 8 || /\s/.test(raw)) {
      errors.push('API key looks invalid — it must be at least 8 characters with no spaces.')
    } else {
      await db.setting.upsert({
        where: { key: SETTING_UPSTREAM_KEY },
        update: { value: raw },
        create: { key: SETTING_UPSTREAM_KEY, value: raw },
      })
      out.upstream = { ...(out.upstream as object | undefined), set: true, masked: maskSecret(raw) }
    }
  }

  // ---- upstream API keys (rotation pool; one per line, `apiKey|baseUrl`) ----
  if (payload.upstreamApiKeys !== undefined) {
    const raw = (payload.upstreamApiKeys ?? '').trim()
    if (!raw) {
      await db.setting.deleteMany({ where: { key: SETTING_UPSTREAM_KEYS } })
      out.upstream = { ...(out.upstream as object | undefined), keysCount: 0 }
    } else {
      const lines = raw.split(/\r?\n/).filter((l) => l.trim())
      const bad = lines.filter((l) => {
        const key = l.split('|', 2)[0].trim()
        return key.length < 8 || /\s/.test(key)
      })
      if (bad.length > 0) {
        errors.push(
          `Each line must be an API key (min 8 chars, no spaces), optionally "apiKey|baseUrl". Problem line: ${bad[0].slice(0, 24)}…`
        )
      } else {
        await db.setting.upsert({
          where: { key: SETTING_UPSTREAM_KEYS },
          update: { value: lines.join('\n') },
          create: { key: SETTING_UPSTREAM_KEYS, value: lines.join('\n') },
        })
        out.upstream = { ...(out.upstream as object | undefined), keysCount: lines.length }
      }
    }
  }

  // ---- upstream Z.ai hosts (A↔B load pool; one URL per line) ----
  if (payload.upstreamHosts !== undefined) {
    const raw = (payload.upstreamHosts ?? '').trim()
    if (!raw) {
      await db.setting.deleteMany({ where: { key: SETTING_UPSTREAM_HOSTS } })
      out.upstream = { ...(out.upstream as object | undefined), hosts: '', hostsCount: 0 }
    } else {
      const lines = raw.split(/[\r\n,]+/).map((l) => l.trim().replace(/\/+$/, '')).filter(Boolean)
      const bad = lines.filter((l) => !/^https?:\/\//i.test(l) || l.length > 300)
      if (bad.length > 0) {
        errors.push(
          `Each host must be an http(s) URL under 300 characters. Problem line: ${bad[0].slice(0, 48)}…`
        )
      } else {
        const unique = [...new Set(lines.map((l) => l.toLowerCase()))]
        await db.setting.upsert({
          where: { key: SETTING_UPSTREAM_HOSTS },
          update: { value: lines.join('\n') },
          create: { key: SETTING_UPSTREAM_HOSTS, value: lines.join('\n') },
        })
        out.upstream = { ...(out.upstream as object | undefined), hosts: lines.join('\n'), hostsCount: unique.length }
      }
    }
  }

  // ---- prime (Ollama) hosts — host-a/host-b pool for the owner's own backend ----
  if (payload.ollamaHosts !== undefined) {
    const raw = (payload.ollamaHosts ?? '').trim()
    if (!raw) {
      await db.setting.deleteMany({ where: { key: SETTING_OLLAMA_HOSTS } })
      out.upstream = { ...(out.upstream as object | undefined), ollamaHosts: '', ollamaHostsCount: 0 }
    } else {
      const lines = raw.split(/[\r\n,]+/).map((l) => l.trim().replace(/\/+$/, '')).filter(Boolean)
      const bad = lines.filter((l) => !/^https?:\/\//i.test(l) || l.length > 300)
      if (bad.length > 0) {
        errors.push(
          `Each prime host must be an http(s) URL under 300 characters. Problem line: ${bad[0].slice(0, 48)}…`
        )
      } else {
        await db.setting.upsert({
          where: { key: SETTING_OLLAMA_HOSTS },
          update: { value: lines.join('\n') },
          create: { key: SETTING_OLLAMA_HOSTS, value: lines.join('\n') },
        })
        out.upstream = { ...(out.upstream as object | undefined), ollamaHosts: lines.join('\n'), ollamaHostsCount: lines.length }
      }
    }
  }

  // ---- DeepSeek token (official sk- key OR web chat userToken) ----
  if (payload.deepseekToken !== undefined) {
    const raw = (payload.deepseekToken ?? '').trim()
    if (!raw) {
      await db.setting.deleteMany({ where: { key: SETTING_DEEPSEEK_TOKEN } })
      out.deepseek = { set: false, masked: null, mode: null }
    } else if (raw.length < 8 || /\s/.test(raw)) {
      errors.push('DeepSeek token looks invalid — it must be at least 8 characters with no spaces.')
    } else {
      await db.setting.upsert({
        where: { key: SETTING_DEEPSEEK_TOKEN },
        update: { value: raw },
        create: { key: SETTING_DEEPSEEK_TOKEN, value: raw },
      })
      out.deepseek = {
        set: true,
        masked: maskSecret(raw),
        mode: raw.startsWith('sk-') ? 'official' : 'web',
      }
    }
  }

  // ---- upstream base URL (optional; empty clears → inherit environment) ----
  if (payload.upstreamBaseUrl !== undefined) {
    const raw = (payload.upstreamBaseUrl ?? '').trim()
    if (!raw) {
      await db.setting.deleteMany({ where: { key: SETTING_UPSTREAM_BASE } })
      out.upstream = { ...(out.upstream as object | undefined), baseUrl: null }
    } else {
      const clean = sanitize(raw)
      if (!clean) {
        errors.push('Upstream base URL must start with http:// or https:// and be under 300 characters.')
      } else {
        await db.setting.upsert({
          where: { key: SETTING_UPSTREAM_BASE },
          update: { value: clean },
          create: { key: SETTING_UPSTREAM_BASE, value: clean },
        })
        out.upstream = { ...(out.upstream as object | undefined), baseUrl: clean }
      }
    }
  }

  if (errors.length > 0) {
    return Response.json({ error: errors.join(' ') }, { status: 400 })
  }

  // Compose the full current upstream state for the client.
  const savedKey = (await getSetting(SETTING_UPSTREAM_KEY)) ?? ''
  const savedBase = await getSetting(SETTING_UPSTREAM_BASE)
  const savedKeys = (await getSetting(SETTING_UPSTREAM_KEYS)) ?? ''
  const savedHosts = (await getSetting(SETTING_UPSTREAM_HOSTS)) ?? ''
  const savedOllamaHosts = (await getSetting(SETTING_OLLAMA_HOSTS)) ?? ''
  const savedDs = ((await getSetting(SETTING_DEEPSEEK_TOKEN)) ?? '').trim()
  const baseUrlRow = await db.setting.findUnique({ where: { key: SETTING_KEY } })
  return Response.json({
    ...out,
    baseUrl: out.baseUrl !== undefined ? out.baseUrl : baseUrlRow?.value ?? null,
    upstream: {
      set: savedKey.trim().length > 0,
      masked: savedKey.trim() ? maskSecret(savedKey.trim()) : null,
      baseUrl: savedBase,
      keysCount: savedKeys.split(/\r?\n/).filter((l) => l.trim().length >= 8).length,
      hosts: savedHosts,
      hostsCount: savedHosts.split(/[\r\n,]+/).filter((l) => /^https?:\/\//i.test(l.trim())).length,
      ollamaHosts: savedOllamaHosts,
      ollamaHostsCount: savedOllamaHosts.split(/[\r\n,]+/).filter((l) => /^https?:\/\//i.test(l.trim())).length,
    },
    deepseek: {
      set: savedDs.length > 0,
      masked: savedDs ? maskSecret(savedDs) : null,
      mode: savedDs.startsWith('sk-') ? 'official' : savedDs ? 'web' : null,
    },
  })
}
