/**
 * Public model catalog for the gateway — KEPT SIMPLE on purpose.
 *
 * Exactly what the owner asked for (2026-11-08, glm-5.4 added 2026-11-24):
 *   - glm-5.3            → flagship (DEFAULT; old prime-v1 name still works)
 *   - glm-5.4            → newest flagship generation (explicit name only)
 *   - glm-5.2            → battle-tested flagship (old prime-v1-stable name)
 *   - glm-5.3-flash      → lightweight speed tier (old prime-v1-fast name)
 *   - deepseek-chat      → DeepSeek via the owner's own token
 *   - deepseek-reasoner  → DeepSeek with thinking enabled
 *   - prime-nolimit      → the owner's own Ollama server (ngrok tunnel)
 *                          (backend model swapped by the owner — currently
 *                           huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct)
 *   - prime-gemma        → same Ollama server, uncensored Gemma 4 26B
 *                          (VladimirGav/gemma4-26b-16GB-VRAM-Uncensored)
 *
 * Any other model name a client sends (claude-*, gpt-*, whatever) resolves to
 * glm-5.3 so every Anthropic-style client keeps working unchanged.
 */

export interface ModelDef {
  id: string
  /** Backend model name sent upstream (glm tiers + the ollama entry). */
  backend?: string
  /** Which upstream serves this entry — failover stays inside a provider. */
  provider?: 'glm' | 'deepseek' | 'ollama'
  /** DeepSeek reasoner: enable thinking. */
  thinking?: boolean
  vision: boolean
  supportsTools: boolean
  /** Legacy / alternate names that resolve to this entry. */
  aliases?: string[]
  label: string
  description: string
}

export function providerOf(entry: ModelDef): 'glm' | 'deepseek' | 'ollama' {
  return entry.provider ?? 'glm'
}

export const PRIME_MODELS: ModelDef[] = [
  {
    id: 'glm-5.3',
    backend: 'glm-5.3',
    provider: 'glm',
    vision: false,
    supportsTools: true,
    aliases: ['prime-v1'],
    label: 'GLM 5.3',
    description: 'Flagship coding model — strongest reasoning, tools + streaming. Use this for Claude Code / zcode.',
  },
  {
    id: 'glm-5.4',
    backend: 'glm-5.4',
    provider: 'glm',
    vision: false,
    supportsTools: true,
    label: 'GLM 5.4',
    description:
      'Newest flagship generation — strongest reasoning and tool calling. Same glm family failover: if 5.4 is busy or unknown upstream, the relay shifts to glm-5.3 / 5.2 automatically.',
  },
  {
    id: 'glm-5.2',
    backend: 'glm-5.2',
    provider: 'glm',
    vision: false,
    supportsTools: true,
    aliases: ['prime-v1-stable'],
    label: 'GLM 5.2',
    description: 'Battle-tested flagship — nearly the same power as glm-5.3 with a longer track record.',
  },
  {
    id: 'glm-5.3-flash',
    backend: 'glm-5.3-flash',
    provider: 'glm',
    vision: false,
    supportsTools: true,
    aliases: ['prime-v1-flash', 'prime-v1-fast'],
    label: 'GLM 5.3 Flash',
    description: 'Lightweight speed tier — quick edits, lookups and high-volume tasks with tool support.',
  },
  {
    id: 'deepseek-chat',
    provider: 'deepseek',
    vision: false,
    supportsTools: false,
    label: 'DeepSeek Chat',
    description:
      "DeepSeek V3-class chat via the owner's own DeepSeek token (official API key or web userToken). Plain chat — no tool calling.",
  },
  {
    id: 'deepseek-reasoner',
    provider: 'deepseek',
    thinking: true,
    vision: false,
    supportsTools: false,
    label: 'DeepSeek Reasoner',
    description:
      "DeepSeek with thinking enabled via the owner's own DeepSeek token. Slower, deeper reasoning. Plain chat — no tool calling.",
  },
  {
    id: 'prime-nolimit',
    backend: 'huihui_ai/qwen3-vl-abliterated:30b-a3b-instruct',
    provider: 'ollama',
    vision: false,
    supportsTools: true,
    label: 'Prime NoLimit',
    description:
      "Uncensored (abliterated) Qwen3-VL 30B (A3B MoE) on the owner's own Ollama server (ngrok tunnel) — no content filters, full IDE tool support. No shared-quota limits: availability depends only on the owner's machine. The relay auto-detects whatever model is currently pulled, so swaps need no config.",
  },
  {
    id: 'prime-gemma',
    backend: 'VladimirGav/gemma4-26b-16GB-VRAM-Uncensored',
    provider: 'ollama',
    vision: false,
    supportsTools: true,
    aliases: ['prime-gemma4', 'prime-gemma4-uncensored'],
    label: 'Prime Gemma 4 Uncensored',
    description:
      "Uncensored Gemma 4 26B (16 GB VRAM build, VladimirGav) on the owner's own Ollama server — same ngrok endpoint as prime-nolimit, no content filters, full IDE tool support through the relay shim + Cursor agent constitution.",
  },
]

const BY_ID = new Map<string, ModelDef>()
for (const m of PRIME_MODELS) {
  BY_ID.set(m.id, m)
  for (const a of m.aliases ?? []) BY_ID.set(a, m)
}

/** Resolve a requested model name to a catalog entry (unknown → glm-5.3). */
export function resolvePrimeModel(requested?: string | null): ModelDef {
  const key = (requested ?? '').trim().toLowerCase()
  return (key && BY_ID.get(key)) || PRIME_MODELS[0]
}

/**
 * Failover candidates when a backend stays busy (429) after retries.
 *
 * Same-provider ONLY (owner clarified 2026-11-28: "on ur host only, not
 * ollama"): the requested model first, then the rest of its provider family.
 * The A ↔ B HOST bounce happens one level down, inside the credential pool
 * (ai.ts): every upstream call picks the healthiest `apiKey|baseUrl`
 * credential, and a busy/down host gets cooled down so the SAME glm model
 * is served from the OTHER glm host. No model-family switching, no Ollama,
 * no DeepSeek in the failover walk.
 */
export function failoverChain(entry: ModelDef): ModelDef[] {
  const provider = providerOf(entry)
  if (provider !== 'glm') return [entry]
  const family = PRIME_MODELS.filter((m) => providerOf(m) === 'glm' && !m.vision && m.supportsTools)
  return [entry, ...family.filter((m) => m.id !== entry.id)]
}
