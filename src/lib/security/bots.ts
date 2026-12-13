// Cloudflare-style user-agent classification for the Prime AI Gateway.
// Owner: "no ai nothing, use cloudflare antibot anti ai, full security increase".
//
// Three block tiers:
//   ai      — known AI crawlers / AI data harvesters (GPTBot, ClaudeBot,
//             CCBot, Bytespider, PerplexityBot, Google-Extended, …) → 403
//             on EVERY route of the gateway.
//   scraper — aggressive SEO / backlink harvesters → 403 everywhere.
//   tool    — exploit toolkit user agents (sqlmap, nikto, gobuster, …) and
//             empty user agents → 403 everywhere.
//
// SAFETY: only exact crawler tokens are matched — never bare vendor names.
// Legit API clients must never be caught: "anthropic-typescript/0.39",
// "Anthropic/JS 0.30", "claude-code/1.0", "OpenAI/NodeJS/4.52", "zai-node",
// "curl/8.5" all pass classification (curl is additionally gated on the
// website surface only, see looksLikeScriptClient).

export type BotKind = 'ai' | 'scraper' | 'tool'

export interface BotVerdict {
  blocked: boolean
  kind: BotKind | null
  name: string
}

const AI_BOTS: Array<[RegExp, string]> = [
  [/gptbot/i, 'GPTBot'],
  [/oai-searchbot/i, 'OAI-SearchBot'],
  [/chatgpt-user/i, 'ChatGPT-User'],
  [/claudebot/i, 'ClaudeBot'],
  [/claude-user/i, 'Claude-User'],
  [/claude-searchbot/i, 'Claude-SearchBot'],
  [/claude-web/i, 'Claude-Web'],
  [/ccbot/i, 'CCBot'],
  [/google-extended/i, 'Google-Extended'],
  [/bytespider/i, 'Bytespider'],
  [/perplexitybot/i, 'PerplexityBot'],
  [/perplexity-user/i, 'Perplexity-User'],
  [/amazonbot/i, 'Amazonbot'],
  [/applebot-extended/i, 'Applebot-Extended'],
  [/meta-externalagent/i, 'meta-externalagent'],
  [/meta-externalfetcher/i, 'meta-externalfetcher'],
  [/facebookbot/i, 'FacebookBot'],
  [/imagesiftbot/i, 'ImagesiftBot'],
  [/youbot/i, 'YouBot'],
  [/diffbot/i, 'Diffbot'],
  [/duckassistbot/i, 'DuckAssistBot'],
  [/coze-ai/i, 'coze-ai'],
  [/pangu/i, 'PanguBot'],
  [/timpibot/i, 'Timpibot'],
  [/omgilibot|omggi/i, 'Omgilibot'],
  [/webzio-extended/i, 'Webzio-Extended'],
  [/ai2bot|ai2-workers/i, 'AI2Bot'],
]

const SEO_SCRAPERS: Array<[RegExp, string]> = [
  [/semrush/i, 'SemrushBot'],
  [/ahrefs/i, 'AhrefsBot'],
  [/mj12bot/i, 'MJ12bot'],
  [/dotbot/i, 'DotBot'],
  [/petalbot/i, 'PetalBot'],
  [/serpstat/i, 'SerpstatBot'],
  [/blexbot/i, 'BLEXBot'],
  [/dataforseo/i, 'DataForSeoBot'],
  [/megaindex/i, 'MegaIndex'],
  [/backlinksextended/i, 'BacklinksExtendedBot'],
  [/deepcrawl/i, 'DeepCrawl'],
  [/rogerbot/i, 'Rogerbot'],
  [/screaming\s*frog/i, 'ScreamingFrogSEO'],
  [/linkdex/i, 'LinkdexBot'],
]

const EXPLOIT_TOOLS: Array<[RegExp, string]> = [
  [/sqlmap/i, 'sqlmap'],
  [/nikto/i, 'nikto'],
  [/nmap scripting engine/i, 'nmap NSE'],
  [/masscan/i, 'masscan'],
  [/zgrab/i, 'zgrab'],
  [/gobuster/i, 'gobuster'],
  [/dirbuster|dirb(?!uster)/i, 'dirbuster'],
  [/wfuzz|ffuf/i, 'wfuzz/ffuf'],
  [/acunetix/i, 'acunetix'],
  [/netsparker/i, 'netsparker'],
  [/nessus/i, 'nessus'],
  [/openvas|greenbone/i, 'openvas'],
  [/wpscan/i, 'wpscan'],
  [/havij/i, 'havij'],
  [/arachni/i, 'arachni'],
  [/w3af/i, 'w3af'],
  [/whatweb/i, 'whatweb'],
]

const NOT_BLOCKED: BotVerdict = { blocked: false, kind: null, name: '' }

/** Classify a request user agent. Pure — no network, no state. */
export function classifyBotUa(ua: string | null | undefined): BotVerdict {
  const agent = (ua ?? '').trim()
  if (!agent) return { blocked: true, kind: 'tool', name: 'empty-user-agent' }
  for (const [re, name] of AI_BOTS) if (re.test(agent)) return { blocked: true, kind: 'ai', name }
  for (const [re, name] of SEO_SCRAPERS) if (re.test(agent)) return { blocked: true, kind: 'scraper', name }
  for (const [re, name] of EXPLOIT_TOOLS) if (re.test(agent)) return { blocked: true, kind: 'tool', name }
  return NOT_BLOCKED
}

/** True when the user agent is a known AI crawler or AI data harvester. */
export function isAiBot(ua: string | null | undefined): boolean {
  return classifyBotUa(ua).kind === 'ai'
}

/**
 * Generic scripting clients (curl, python-requests, wget, …). These are fine
 * for the API surface (auth + rate limits protect it) but the website /
 * dashboard surface is browser-only — Cloudflare "bot fight mode" behavior.
 */
const SCRIPT_CLIENTS =
  /^(curl\/|wget|python-requests|python-urllib|python-httpx|go-http-client|java\/|apache-httpclient|libwww|okhttp|node-fetch|undici\/|axios\/|postman|insomnia|scrapy|aiohttp|httpclient)/i

export function looksLikeScriptClient(ua: string | null | undefined): boolean {
  const agent = (ua ?? '').trim()
  if (!agent) return true
  return SCRIPT_CLIENTS.test(agent)
}
