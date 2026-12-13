import { getUpstreamPool } from '@/lib/relay/ai'
import { deepseekCompletion } from '@/lib/relay/deepseek'
import { anthropicError, authenticateRequest } from '@/lib/relay/auth'
import { streamMetaEnabled } from '@/lib/security/stealth'
import { logRequest } from '@/lib/relay/logging'
import { resolvePrimeModel, failoverChain, providerOf, type ModelDef } from '@/lib/relay/models'
import { ollamaCompletion, ollamaHealthyAlternative, ollamaHostList } from '@/lib/relay/ollama'
import {
  assertUpstreamReady,
  classifyUpstreamError,
  ClientGoneError,
  noteProbeSettled,
  poolOf,
  upstreamBreakerState,
  UpstreamBusyError,
  withUpstreamRetry,
  withUpstreamSlot,
  type BusyKind,
} from '@/lib/relay/upstream-resilience'
import {
  anthropicResponseToSSE,
  anthropicToOpenAI,
  anthropicToVision,
  createAnthropicSSEStream,
  estimateRequestTokens,
  openAIToAnthropicResponse,
  type AnthropicRequest,
} from '@/lib/relay/translate'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
}

/*
 * "Fast flow" design (2026-11-08):
 *
 * The OLD route walked the whole retry + failover chain BEFORE returning any
 * response — clients stared at a silent connection for up to ~40s (gate queue
 * + wide backoff + 5 tiers) and IDEs like zcode declared the request dead and
 * reconnected, spawning zombie loops that still held upstream slots.
 *
 * NOW:
 *   - Streaming requests get their SSE response IMMEDIATELY and heartbeat
 *     comment lines (`: ping`) for the entire stream lifetime — the wire is
 *     never silent for more than ~1.5s, so no client-side reconnects, even
 *     while we retry/failover or while the backend thinks silently (its
 *     reasoning deltas are dropped by the translator).
 *   - The retry/failover walk happens INSIDE the stream with fast pacing
 *     (2 attempts, ~0.7s apart, then next tier) and a hard acquire deadline.
 *   - If every tier stays busy, the client gets a proper Anthropic in-stream
 *     `error` event (rate_limit_error) with a retry hint — never a hang.
 *   - Client disconnects cancel everything instantly (no zombie retries).
 */
const HEARTBEAT_MS = 1_500
/*
 * Acquire deadlines. Streaming requests send heartbeat pings for the whole
 * wait, so the client never sees silence — that makes LONG patience safe:
 * the upstream's saturation windows run ~35-60s (account-level TPM rolls
 * over per minute), so streaming requests keep hunting (retry sweeps across
 * the failover chain, 2s between sweeps) for up to 90s before giving up.
 * Non-streaming JSON can't heartbeat, so it stays on a short deadline and
 * relies on the client's own 429 retry-backoff.
 */
const STREAM_DEADLINE_MS = 90_000
const JSON_DEADLINE_MS = 20_000

const STREAM_RETRY = { attempts: 2, baseDelayMs: 700, maxDelayMs: 2_500, jitterMs: 300 }
const JSON_RETRY = { attempts: 3, baseDelayMs: 1_000, maxDelayMs: 4_000, jitterMs: 400 }

/** Rejects with ClientGoneError the moment the client hangs up. */
function clientGone(signal: AbortSignal): Promise<never> {
  const p = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(new ClientGoneError())
      return
    }
    signal.addEventListener('abort', () => reject(new ClientGoneError()), { once: true })
  })
  p.catch(() => {}) // never surface as unhandled rejection
  return p
}

/**
 * Tier-fail log throttle. A 90s hunt sweeps the failover chain ~45 times
 * (5 candidates per sweep); logging every transition produced ~250 rows
 * per request — a wall of "errors" that drowned the real signal in the
 * request log and made an honest hunt look like an outage. Now the FIRST
 * failure of each distinct kind logs immediately, repeats are counted
 * silently and re-logged only every 25th occurrence with an ×N marker.
 * The final error row still carries the accurate verdict.
 */
function createTierFailLogger(
  log: (error: string) => void
): (candidate: ModelDef, next: ModelDef, error: string, kind: BusyKind) => void {
  const seen = new Map<string, number>()
  return (candidate, next, error, kind) => {
    const prefix =
      kind === 'rate-limit' ? 'Backend busy' : kind === 'breaker' ? 'Pool cooling down' : 'Connection error'
    // Breaker messages carry a live cooldown countdown ("for 7s…6s…") that
    // would defeat dedup — strip it so repeats collapse into one counter.
    const normalized = error.replace(/cooling down for \d+s/, 'cooling down').slice(0, 160)
    const key = `${candidate.id}|${kind}|${normalized}`
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    if (n === 1 || n % 25 === 0) {
      log(
        `${prefix} — failing over (${candidate.id} → ${next.id}): ${normalized}${n > 1 ? ` (×${n} so far)` : ''}`
      )
    }
  }
}

/**
 * Anthropic Messages API compatible endpoint.
 * Claude Code (and any Anthropic SDK client) can point ANTHROPIC_BASE_URL here.
 */
export async function POST(req: Request) {
  const auth = await authenticateRequest(req)
  if (!auth.ok) {
    return anthropicError('authentication_error', auth.message, auth.status)
  }

  // No gateway-side rate limiting — this is a personal gateway and the owner
  // wants every request attempted. The only throttling that can ever occur
  // is the upstream backend's own 429s (handled by the resilience layer).

  let body: AnthropicRequest
  try {
    body = (await req.json()) as AnthropicRequest
  } catch {
    return anthropicError('invalid_request_error', 'Request body is not valid JSON.', 400)
  }

  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
    return anthropicError(
      'invalid_request_error',
      "Invalid request: a non-empty \"messages\" array is required (Anthropic Messages API format).",
      400
    )
  }

  const stream = body.stream === true
  // Resolve the requested (or defaulted) model — unknown names → prime-v1.
  const entry = resolvePrimeModel(body.model as string | undefined)
  const model = entry.id
  const inputEstimate = estimateRequestTokens(body)
  const startedAt = Date.now()
  const signal = req.signal

  try {
    const pool = await getUpstreamPool()

    // Label + id of the credential that served / just failed the most recent
    // upstream call — label surfaces in the stream transparency comment +
    // x-prime-credential; id drives the high-usage FAST-SWITCH signal.
    let lastCredLabel = 'hosted'
    let lastCredId: string | null = null

    // Build an upstream caller for a concrete catalog candidate. EVERY call
    // picks the currently-healthiest credential from the rotation pool; a
    // 429 cools that key down so the very next attempt (retry, next tier,
    // next sweep) SHIFTS to another backend automatically.
    const callFor = async (candidate: ModelDef, extra: Record<string, unknown>) => {
      const provider = candidate.provider ?? 'glm'
      // DeepSeek runs on the owner's OWN token (dashboard setting), and
      // prime-nolimit on the owner's OWN Ollama server — neither touches the
      // shared platform credential pool; bypass pool rotation entirely.
      if (provider === 'deepseek') {
        lastCredLabel = 'deepseek'
        lastCredId = null
        return deepseekCompletion({
          body,
          modelId: candidate.id,
          thinking: candidate.thinking === true,
          stream: extra.stream === true,
        })
      }
      if (provider === 'ollama') {
        lastCredLabel = 'ollama'
        lastCredId = null
        // candidate.backend = the exact model pulled on the owner's Ollama
        // server (catalog is the single source of truth; ollama.ts still
        // auto-resolves if the server doesn't have it).
        return ollamaCompletion({ body, stream: extra.stream === true, model: candidate.backend })
      }
      const cred = pool.pick()
      lastCredId = cred.id
      const client = cred.client
      if (!client) {
        throw new Error(cred.clientError ?? 'No upstream credential available')
      }
      try {
        let result: unknown
        if (candidate.vision) {
          const visionBody = {
            model: candidate.backend!,
            messages: anthropicToVision(body),
            thinking: { type: 'disabled' as const },
          }
          result = await client.chat.completions.createVision({ ...visionBody, ...extra })
        } else {
          const openaiBody = { ...anthropicToOpenAI(body), ...(candidate.backend ? { model: candidate.backend } : {}) }
          result = await client.chat.completions.create({ ...openaiBody, ...extra })
        }
        pool.noteSuccess(cred.id)
        lastCredLabel = cred.label
        return result
      } catch (e) {
        const cls = classifyUpstreamError(e)
        if (cls.rateLimited) {
          pool.noteRateLimit(cred.id)
        } else {
          const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
          if (/401|403|unauthor|invalid.{0,16}(api.?key|token)|api.?key.{0,16}invalid/i.test(msg)) {
            pool.noteAuthFailure(cred.id)
          } else {
            // Host down / timed out / hung — cool it down like a 429 so the
            // SAME model is served from the OTHER glm host (host A ↔ host B).
            pool.noteTransportFailure(cred.id)
          }
        }
        throw e
      }
    }

    /**
     * Hunt for upstream capacity: repeated sweeps of the failover chain —
     * concurrency gate + fast retry per tier — until the deadline. Sweep 1
     * walks quality-first (requested tier → other glm tiers). If the whole
     * chain proved saturated, later sweeps continue in the same order —
     * credential cooldowns shift load across the pool between sweeps.
     * Fully abort-aware. Throws ClientGoneError (client left),
     * UpstreamBusyError kind 'deadline' (time up, with an honest
     * rate-limit-vs-transport verdict) or the terminal upstream error itself.
     *
     * Per-pool breakers: a candidate whose OWN pool breaker is open is
     * skipped (not fatal) so the other tiers still get their shot while
     * that pool cools down.
     */
    const acquireUpstream = async (
      pacing: typeof STREAM_RETRY,
      deadlineMs: number,
      onTierFail: (candidate: ModelDef, next: ModelDef, error: string, kind: BusyKind) => void
    ): Promise<{ result: unknown; used: ModelDef; degraded: boolean; cred: string }> => {
      const gone = clientGone(signal)
      const baseChain = failoverChain(entry)
      const retryOrder = baseChain
      const deadlineAt = Date.now() + deadlineMs
      // Failure-kind tallies — the deadline verdict must tell the truth:
      // "rate limit" only when the failures actually WERE rate limits.
      let rlFails = 0
      let transportFails = 0
      const deadlineError = () => {
        const secs = Math.round((Date.now() - startedAt) / 1000)
        if (transportFails === 0) {
          return new UpstreamBusyError(
            `Upstream rate limit persisted through ${secs}s of retry sweeps across the whole failover chain`,
            10,
            'rate-limit'
          )
        }
        if (rlFails === 0) {
          return new UpstreamBusyError(
            `Could not reach the model backend for ${secs}s of retry sweeps across the whole failover chain (${transportFails} connection failures) — the upstream network path is failing, not rate-limiting`,
            5,
            'transport'
          )
        }
        return new UpstreamBusyError(
          `Model backend failures persisted through ${secs}s of retry sweeps (${rlFails} rate-limit, ${transportFails} connection) across the whole failover chain`,
          8,
          rlFails >= transportFails ? 'rate-limit' : 'transport'
        )
      }

      for (let sweep = 1; ; sweep++) {
        const chain = sweep === 1 ? baseChain : retryOrder
        let realAttempts = 0
        for (let ci = 0; ci < chain.length; ci++) {
          const candidate = chain[ci]
          if (signal.aborted) throw new ClientGoneError()
          if (Date.now() >= deadlineAt) throw deadlineError()
          const bpool = providerOf(candidate) !== 'glm'
            ? providerOf(candidate) // deepseek / ollama get their own breaker — the quota is the owner's own
            : poolOf(candidate.backend ?? candidate.id)
          // EVERY-HOST coverage: the retry loop gets one attempt per host in
          // the relevant pool, so a high-usage walk hands over a→b→c with
          // zero naps while siblings are healthy (owner: "on every host it
          // should get highest priority must get").
          const ollamaHosts = providerOf(candidate) === 'ollama' ? await ollamaHostList() : null
          const poolAttempts = ollamaHosts
            ? ollamaHosts.length
            : providerOf(candidate) === 'glm'
              ? pool.size
              : 1
          try {
            // Fast-fail while THIS pool's breaker is open / probing — don't
            // hammer. Other pools are unaffected (per-pool breakers).
            assertUpstreamReady(bpool)
            realAttempts++
            const result = await withUpstreamSlot(
              () =>
                withUpstreamRetry(() => callFor(candidate, stream ? { stream: true } : {}), {
                  ...pacing,
                  attempts: Math.max(pacing.attempts, poolAttempts),
                  signal,
                  pool: bpool,
                  // HIGH-USAGE FAST-SWITCH — highest priority on EVERY host
                  // lane: the instant a host 429s / bails busy, if a sibling
                  // host in ITS pool is healthy, retry NOW (zero backoff).
                  // The next callFor re-picks the pool — this is the actual
                  // host-a → host-b handover moment, on every lane.
                  fastSwitch: () =>
                    providerOf(candidate) === 'glm'
                      ? lastCredId
                        ? pool.hasHealthyAlternative(lastCredId)
                        : pool.size > 1
                      : providerOf(candidate) === 'ollama' && ollamaHealthyAlternative(),
                }),
              signal
            )
            return { result, used: candidate, degraded: candidate.id !== entry.id, cred: lastCredLabel }
          } catch (e) {
            if (e instanceof ClientGoneError) throw e
            if (e instanceof UpstreamBusyError) {
              if (e.kind === 'breaker') {
                // This candidate's POOL is cooling down — skip to the next
                // tier instead of killing the hunt (the other tiers stay
                // available while this pool cools).
                const next = chain[ci + 1] ?? retryOrder[0]
                onTierFail(candidate, next, e.message, 'breaker')
                continue
              }
              throw e // 'deadline' — hunt over
            }
            const cls = classifyUpstreamError(e)
            if (!cls.retryable) throw e
            if (cls.rateLimited) rlFails++
            else {
              transportFails++
              // Network blip / queue timeout — don't leave the half-open probe
              // lock stuck (only a 429 path clears it via the breaker reopen).
              noteProbeSettled(bpool)
            }
            const next = chain[ci + 1] ?? retryOrder[0]
            onTierFail(candidate, next, (e instanceof Error ? e.message : String(e)).slice(0, 200), cls.rateLimited ? 'rate-limit' : 'transport')
          }
        }
        // Full sweep exhausted while still retryable → sweep again until the
        // deadline (the inner loop's deadline check throws when time is up).
        // Nap between sweeps: a saturated TPM window won't reopen instantly,
        // so 2s keeps sweeps aligned with quota rollover without hammering.
        // If a whole sweep was skipped by open breakers (zero real attempts),
        // breathe 1s so we don't spin hot against the deadline.
        const napMs = realAttempts === 0 ? 1_000 : 2_000
        await Promise.race([new Promise<void>((r) => setTimeout(r, napMs)), gone])
        if (signal.aborted) throw new ClientGoneError()
      }
    }

    if (stream) {
      const gone = clientGone(signal)
      const encoder = new TextEncoder()

      const sse = new ReadableStream<Uint8Array>({
        async start(controller) {
          let pingTimer: ReturnType<typeof setInterval> | null = null
          const ping = () => {
            try {
              controller.enqueue(encoder.encode(': ping\n\n'))
            } catch {
              // controller closed (client left) — timer cleared below
            }
          }
          // Heartbeat for the WHOLE stream lifetime: pre-response retries,
          // failover waits and silent thinking phases all keep the wire warm.
          pingTimer = setInterval(ping, HEARTBEAT_MS)
          ping()
          const stopPings = () => {
            if (pingTimer) {
              clearInterval(pingTimer)
              pingTimer = null
            }
          }

          let upstreamReader: ReadableStreamDefaultReader<Uint8Array> | null = null

          try {
            const { result, used, degraded, cred } = await acquireUpstream(
              STREAM_RETRY,
              STREAM_DEADLINE_MS,
              createTierFailLogger((error) =>
                logRequest({
                  keyId: auth.apiKey.id,
                  keyName: auth.apiKey.name,
                  endpoint: '/v1/messages',
                  model: entry.backend ?? entry.id,
                  stream: true,
                  durationMs: Date.now() - startedAt,
                  status: 'fallback',
                  error,
                })
              )
            )

            // Owner-only transparency line (SSE comment — every parser
            // ignores it). STEALTH: OFF by default — it names the serving
            // backend + credential to whoever holds the stream. Set
            // PRIME_STREAM_META=1 to see it during your own debugging.
            if (streamMetaEnabled()) {
              controller.enqueue(
                encoder.encode(`: prime backend=${used.backend ?? used.id} cred=${cred} fallback=${degraded ? '1' : '0'}\n\n`)
              )
            }

            // Normal path: upstream really streamed — translate OpenAI SSE →
            // Anthropic SSE chunk by chunk.
            if (result && typeof (result as ReadableStream).getReader === 'function') {
              upstreamReader = (result as ReadableStream<Uint8Array>)
                .pipeThrough(
                  createAnthropicSSEStream({
                    model,
                    inputTokens: inputEstimate,
                    onDone: (info) => {
                      logRequest({
                        keyId: auth.apiKey.id,
                        keyName: auth.apiKey.name,
                        endpoint: '/v1/messages',
                        model,
                        stream: true,
                        inputTokens: info.inputTokens,
                        outputTokens: info.outputTokens,
                        durationMs: Date.now() - startedAt,
                        status: 'ok',
                      })
                    },
                  })
                )
                .getReader()
              for (;;) {
                const chunk = await Promise.race([upstreamReader.read(), gone])
                if (chunk.done) break
                controller.enqueue(chunk.value)
              }
            } else {
              // Upstream ignored stream:true and answered plain JSON —
              // synthesize the Anthropic SSE sequence from it.
              const anthropic = openAIToAnthropicResponse(result, model)
              logRequest({
                keyId: auth.apiKey.id,
                keyName: auth.apiKey.name,
                endpoint: '/v1/messages',
                model: anthropic.model,
                stream: true,
                inputTokens: anthropic.usage.input_tokens,
                outputTokens: anthropic.usage.output_tokens,
                durationMs: Date.now() - startedAt,
                status: 'ok',
              })
              upstreamReader = anthropicResponseToSSE(anthropic).getReader()
              for (;;) {
                const chunk = await Promise.race([upstreamReader.read(), gone])
                if (chunk.done) break
                controller.enqueue(chunk.value)
              }
            }
            stopPings()
            controller.close()
          } catch (e) {
            stopPings()
            if (e instanceof ClientGoneError || signal.aborted) {
              // Client is gone — tear down the upstream pipe and close quietly.
              try {
                upstreamReader?.cancel()
              } catch {
                /* already torn down */
              }
              try {
                controller.close()
              } catch {
                /* already closed */
              }
              return
            }
            const message = e instanceof Error ? e.message : String(e)
            logRequest({
              keyId: auth.apiKey.id,
              keyName: auth.apiKey.name,
              endpoint: '/v1/messages',
              model: entry.backend ?? entry.id,
              stream: true,
              durationMs: Date.now() - startedAt,
              status: 'error',
              error: message.slice(0, 500),
            })
            const cls = classifyUpstreamError(e)
            const bs = upstreamBreakerState()
            // Honest verdict: a deadline UpstreamBusyError carries its own kind
            // (rate-limit vs transport vs breaker); raw errors classify by
            // message. rate_limit_error only for genuine rate limits.
            const busyError = e instanceof UpstreamBusyError
            const kind: BusyKind = busyError
              ? e.kind
              : cls.retryable && cls.rateLimited
                ? 'rate-limit'
                : 'transport'
            const retryAfter = busyError
              ? e.retryAfterSec ?? 10
              : cls.retryAfterSec ?? (bs.open ? Math.max(1, Math.ceil(bs.retryInMs / 1000)) : 5)
            // Accurate taxonomy: real upstream 429s → rate_limit_error;
            // transport failures (connection refused, blips) → api_error.
            // Both are auto-retried by Anthropic-SDK clients.
            // STEALTH: no upstream error text, no retry-machinery detail.
            // Only the error TYPE + Retry-After survive (SDK clients need
            // those to behave). Full detail stays in the dashboard logs.
            const rateLimited = kind === 'rate-limit' || kind === 'breaker'
            const reason = rateLimited
              ? 'The service is busy right now'
              : 'The service could not be reached'
            const errorEvent = cls.retryable
              ? {
                  type: 'error',
                  error: {
                    type: rateLimited ? 'rate_limit_error' : 'api_error',
                    message: `${reason}. Please retry in ${retryAfter}s.`,
                  },
                }
              : {
                  type: 'error',
                  error: {
                    type: 'api_error',
                    message: 'The service is temporarily unavailable. Please retry shortly.',
                  },
                }
            try {
              controller.enqueue(
                encoder.encode(`event: error\ndata: ${JSON.stringify(errorEvent)}\n\n`)
              )
              controller.close()
            } catch {
              /* client already gone */
            }
          }
        },
        cancel() {
          // Client disconnected — Next.js closes the body from its side.
          // Stop the heartbeat loop immediately.
          // (Upstream acquisition is aborted via req.signal separately.)
        },
      })

      return new Response(sse, {
        status: 200,
        headers: streamMetaEnabled()
          ? { ...SSE_HEADERS, 'x-prime-backend': entry.backend ?? entry.id }
          : { ...SSE_HEADERS },
      })
    }

    // ------------------------------------------------- non-streaming path
    const { result, used, degraded, cred } = await acquireUpstream(
      JSON_RETRY,
      JSON_DEADLINE_MS,
      createTierFailLogger((error) =>
        logRequest({
          keyId: auth.apiKey.id,
          keyName: auth.apiKey.name,
          endpoint: '/v1/messages',
          model: entry.backend ?? entry.id,
          stream: false,
          durationMs: Date.now() - startedAt,
          status: 'fallback',
          error,
        })
      )
    )

    // STEALTH: no infra headers on non-streaming responses either.
    const relayHeaders: Record<string, string> = streamMetaEnabled()
      ? {
          'x-prime-credential': cred,
        }
      : {}
    if (streamMetaEnabled() && used.backend) relayHeaders['x-prime-backend'] = used.backend
    if (streamMetaEnabled() && degraded) relayHeaders['x-prime-fallback'] = '1'

    const anthropic = openAIToAnthropicResponse(result, model)
    logRequest({
      keyId: auth.apiKey.id,
      keyName: auth.apiKey.name,
      endpoint: '/v1/messages',
      model: anthropic.model,
      stream: false,
      inputTokens: anthropic.usage.input_tokens,
      outputTokens: anthropic.usage.output_tokens,
      durationMs: Date.now() - startedAt,
      status: 'ok',
    })
    return Response.json(anthropic, { headers: relayHeaders })
  } catch (e) {
    if (e instanceof ClientGoneError || signal.aborted) {
      // Client hung up while we were working — nothing to answer to.
      logRequest({
        keyId: auth.apiKey.id,
        keyName: auth.apiKey.name,
        endpoint: '/v1/messages',
        model: entry.backend ?? entry.id,
        stream,
        durationMs: Date.now() - startedAt,
        status: 'error',
        error: 'client disconnected',
      })
      return new Response(null, { status: 499 })
    }

    const message = e instanceof Error ? e.message : String(e)
    logRequest({
      keyId: auth.apiKey.id,
      keyName: auth.apiKey.name,
      endpoint: '/v1/messages',
      model: entry.backend ?? entry.id,
      stream,
      durationMs: Date.now() - startedAt,
      status: 'error',
      error: message.slice(0, 500),
    })

    // Upstream stayed busy through retries and failover (or the breaker is
    // open) — surface a retryable error so clients back off automatically.
    // Real upstream 429s → 429 rate_limit_error; transport failures → 502
    // api_error. Both carry Retry-After and are auto-retried by SDK clients.
    // Deadline/breaker errors (UpstreamBusyError) pass their own wording +
    // kind through so the verdict matches what actually happened.
    const cls = classifyUpstreamError(e)
    if (cls.retryable) {
      const bs = upstreamBreakerState()
      const busyError = e instanceof UpstreamBusyError
      const kind: BusyKind = busyError
        ? e.kind
        : cls.rateLimited
          ? 'rate-limit'
          : 'transport'
      const retryAfter = busyError
        ? e.retryAfterSec ?? 10
        : cls.retryAfterSec ?? (bs.open ? Math.max(1, Math.ceil(bs.retryInMs / 1000)) : 5)
      const rateLimited = kind === 'rate-limit' || kind === 'breaker'
      // STEALTH: no rotation note, no pool-size disclosure, no dashboard
      // references in client-facing errors. Owner sees everything in the
      // dashboard logs instead.
      const reason = rateLimited ? 'The service is busy right now' : 'The service could not be reached'
      return Response.json(
        {
          type: 'error',
          error: {
            type: rateLimited ? 'rate_limit_error' : 'api_error',
            message: `${reason}. Please retry in ${retryAfter}s.`,
          },
        },
        { status: rateLimited ? 429 : 502, headers: { 'Retry-After': String(retryAfter) } }
      )
    }

    return anthropicError(
      'api_error',
      'The service is temporarily unavailable. Please retry shortly.',
      502
    )
  }
}

// STEALTH: the GET used to describe the endpoint and protocol (recon gold).
// Now it is an anonymous 404 shaped like an Anthropic error so SDK parsers
// cope — it reveals nothing about what lives here.
export async function GET() {
  return Response.json(
    { type: 'error', error: { type: 'not_found_error', message: 'Not found' } },
    { status: 404 }
  )
}
