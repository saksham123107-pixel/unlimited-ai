# Arena.ai build prompt — Prime Gateway clone (Anthropic-compatible AI gateway on Z.ai models)

Paste everything below the line into arena.ai as the first project prompt.

---

Build "Prime Gateway" — a production-ready AI gateway: an Anthropic-compatible API with a private admin dashboard. Single Next.js project (App Router, TypeScript, Tailwind). Two faces: a public API at `/v1/*` and a browser-only dashboard at `/`.

## 1) CORE API — POST /v1/messages (100% Anthropic Messages API compatible)

- Accept Anthropic request shape: `{ model, max_tokens, messages:[{role:"user"|"assistant", content: string | [{type:"text",text} | {type:"tool_use",id,name,input} | {type:"tool_result",tool_use_id,content}] }], system, stream, temperature, top_p, tools, tool_choice, stop_sequences, metadata }`
- Auth: `x-api-key` OR `Authorization: Bearer <gateway key>`, plus `anthropic-version` header (accept any value).
- Respond Anthropic shape: `{ id:"msg_...", type:"message", role:"assistant", model, content:[{type:"text",text}|{type:"tool_use",...}], stop_reason:"end_turn"|"max_tokens"|"tool_use", usage:{input_tokens, output_tokens} }`
- Streaming (`stream=true`): `text/event-stream` with Anthropic SSE event order exactly: `message_start` → `content_block_start` → `content_block_delta` (`text_delta` / `input_json_delta`) → `content_block_stop` → `message_delta` (stop_reason + usage) → `message_stop`, with `": ping"` keepalive comments every ~15s. First byte must reach the client within ~2s of upstream starting.
- Errors as Anthropic JSON: `{ type:"error", error:{ type, message } }` — 400 invalid_request_error, 401 authentication_error, 404 not_found_error, 413/429/500 similarly. Never leak upstream provider names in error bodies.
- `GET /v1/models` returns the model registry.

## 2) UPSTREAM — Z.ai ONLY, via z-ai-web-dev-sdk (same backend pattern as the reference project)

- Primary client: the `z-ai-web-dev-sdk` npm package. `import ZAI from 'z-ai-web-dev-sdk'` → `const zai = await ZAI.create()` → `zai.chat.completions.create({ model, messages, stream, temperature, top_p, max_tokens, tools })` — OpenAI-style params, streaming comes back as an async iterable of deltas. The SDK loads its own credentials from the environment (`.z-ai-config`); NEVER hardcode or commit keys. Cache the client once (singleton) and reuse it across requests.
- Fallback lane (same interface): raw OpenAI-style `POST https://api.z.ai/api/paas/v4/chat/completions`, `Authorization: Bearer ${ZAI_API_KEY}` — used for owner-supplied extra credentials and for environments where the SDK has no config. Z.ai is the single backend for every model — there are no other providers, no other vendors.
- Credential pool (exactly like the reference project): ONE pool of Z.ai credentials = the builtin SDK client + any number of owner-saved `apiKey|baseUrl` pairs (dashboard Settings or env, e.g. `ZAI_UPSTREAM_KEYS`, extra hosts via `ZAI_HOSTS`). Every upstream call picks the HEALTHIEST credential (fewest recent 429s → least-recently-used). A 429 cools that credential down and the next call instantly shifts to another; credentials recover automatically after cooldown.
- Translate Anthropic ⇄ OpenAI/SDK params on the fly: system prompt, message roles, max_tokens, temperature, top_p, stop sequences, and tool calling (Anthropic `tool_use`/`tool_result` blocks ⇄ OpenAI `tool_calls`). Merge streamed deltas back into Anthropic blocks.
- Model registry (DB table or config), Z.ai models only: `glm-5.4`, `glm-5.3` (DEFAULT — any unknown model name falls back to it), `glm-5.2`, `glm-5.3-flash`. Fields: id, label, upstream_model, supports_tools, enabled. A request naming a model outside this registry is served by the default model, never rejected.

## 3) RESILIENCE — host pool + failover

- All upstream hosts live in one pool with health tracking (consecutive 429/5xx/timeout counters, LRU rotation for even load spreading).
- On 429/5xx/timeout: instantly retry on the next healthy host (max 2 retries, skip long backoff if a sibling is healthy). `/v1/messages` must survive one host being fully down with zero config change.

## 4) KEYS + DASHBOARD

- Gateway keys: `sk-gw-<64 hex>`, stored hashed (show full key once at creation). Create/revoke from dashboard. Per-key stats: requests, input/output tokens, last-used.
- Dashboard (cookie session via `ADMIN_PASSWORD`): Overview (usage today/7d, per-model chart, latency), Keys, Logs (last 200 requests: time, key, model, tokens, latency, status — never store message bodies), Models, Hosts, Settings. Clean dark UI.
- Storage: SQLite via Prisma, or a JSON file store — zero external services required.

## 5) SECURITY MIDDLEWARE (app-level, no external WAF)

- Per-IP sliding-window rate limits: API 120/min, dashboard 90/min (env-tunable) → 429 + Retry-After. Rejected requests still count (keeps the window hot).
- Brute-force lock: 12 bad keys / 10 min / IP → 429 with lockout seconds; successful auth resets the counter.
- Block AI scrapers & exploit tools by exact user-agent tokens on ALL routes (GPTBot, ClaudeBot, CCBot, Bytespider, PerplexityBot, Google-Extended, semrush, ahrefs, sqlmap, nikto, masscan...) → 403. Never match bare vendor words (must not 403 legit SDK clients like "anthropic-typescript/0.39" or "curl/8" on API routes).
- Dashboard face is browser-only: script-like UAs (curl/wget/python-requests/axios, empty UA) get 403 on web routes but still pass on `/v1/*` to reach real auth.
- Honeypot: instant 403 + short tarpit for `/.env*`, `/.git`, `/wp-login.php`, `/phpmyadmin`, `/actuator`, `backup.sql` etc. (normalized path decoding, never matches real API routes).
- Every response gets security headers: nosniff, X-Frame-Options DENY, HSTS, strict CSP (frame-ancestors none), X-Robots-Tag "noindex, noai". poweredByHeader off, no production source maps, strip console logs in prod, 25 MiB body cap on `/v1/*`.
- Streaming never exposes upstream identity in SSE comments or headers (no ": backend=..." hints).

## 6) DELIVERY

- One repo. `npm install && npm run dev` runs everything (dependency: `z-ai-web-dev-sdk`). README with: env vars (`ZAI_API_KEY` for the fallback lane, `ADMIN_PASSWORD`, rate-limit knobs), how the SDK lane gets its credentials, curl examples for non-streaming + streaming, and a "connect any Anthropic client" section (base_url = http://localhost:3000, api_key = gateway key).
- Include an automated test script that asserts: valid key 200, bad key 401, unknown model falls back to default, SSE event order, tool-call round trip, bot UA 403, rate limit 429.

Build order: API core (translate + stream) verified with curl first → dashboard → security middleware → tests.
