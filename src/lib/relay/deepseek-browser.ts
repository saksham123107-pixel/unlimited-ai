/**
 * DeepSeek via Playwright — a REAL browser session at chat.deepseek.com.
 *
 * Why: DeepSeek's anti-abuse kills copied userTokens after a few direct
 * HTTP calls (observed 2026-11-08: 3 completions → 40003 INVALID_TOKEN on
 * every endpoint). A real Chromium keeps a fully-fingerprinted session:
 * the site manages its own token (rotation included), so the session stays
 * alive. When the site rotates the userToken, we sync the new value back
 * into the gateway DB automatically.
 *
 * Transport: UI automation (new chat → type → submit → poll the answer DOM
 * node) because in-page fetches lack the site's proof-of-work header. The
 * poller re-emits deltas as DeepSeek patch-protocol SSE lines
 * ({"p":"response/content","v":…} … {"p":"response/status","v":"FINISHED"}),
 * so the SAME parser used for direct-HTTP mode consumes the stream
 * unchanged.
 *
 * One completion runs at a time (mutex) — a single-owner gateway.
 */

import { chromium, type BrowserContext, type Page } from 'playwright-core'
import path from 'node:path'
import { db } from '@/lib/db'

const SETTING_DEEPSEEK_TOKEN = 'deepseekToken'
const DS_HOME = 'https://chat.deepseek.com/'
const PROFILE_DIR = process.env.DS_PROFILE_DIR || path.join(process.cwd(), '.ds-profile')

const NAV_TIMEOUT_MS = 45_000
const ANSWER_TIMEOUT_MS = 150_000
const POLL_INTERVAL_MS = 180
const STABLE_MS = 2_500

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

// ------------------------------------------------------------------ context

let ctxPromise: Promise<BrowserContext> | null = null

async function getContext(): Promise<BrowserContext> {
  if (!ctxPromise) {
    ctxPromise = chromium
      .launchPersistentContext(PROFILE_DIR, {
        headless: true,
        userAgent: UA,
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        timezoneId: 'Asia/Kolkata',
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
      })
      .catch((e) => {
        ctxPromise = null
        throw e
      })
  }
  return ctxPromise
}

async function getPage(ctx: BrowserContext): Promise<Page> {
  const page = ctx.pages()[0] ?? (await ctx.newPage())
  return page
}

// ------------------------------------------------------------------ login

export interface DsBrowserLogin {
  ok: boolean
  /** Token currently live in the browser localStorage (may have rotated). */
  liveToken: string | null
  reason?: string
}

/**
 * Load chat.deepseek.com, inject the DB token if the browser isn't already
 * logged in with it, verify via an in-page /users/current call, and sync a
 * rotated token back into the DB.
 */
export async function ensureDeepseekLogin(dbToken: string): Promise<DsBrowserLogin> {
  const ctx = await getContext()
  const page = await getPage(ctx)
  await page.goto(DS_HOME, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => {})
  await page.waitForTimeout(1_500)

  let live = await page.evaluate(() => window.localStorage.getItem('userToken') ?? '')
  if (live !== dbToken) {
    await page.evaluate((t) => window.localStorage.setItem('userToken', t), dbToken)
    await page.goto(DS_HOME, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }).catch(() => {})
    await page.waitForTimeout(1_500)
    live = await page.evaluate(() => window.localStorage.getItem('userToken') ?? '')
  }

  const code = await page.evaluate(async (tok) => {
    try {
      const res = await fetch('/api/v0/users/current', {
        headers: { authorization: `Bearer ${tok}` },
      })
      const j = (await res.json()) as { code?: number }
      return j.code ?? -1
    } catch {
      return -2
    }
  }, live)

  if (code !== 0) {
    return {
      ok: false,
      liveToken: live || null,
      reason:
        'DeepSeek web session is not logged in — the token is invalid or expired. Copy a FRESH userToken from chat.deepseek.com (DevTools → Application → Local Storage → userToken) into the dashboard.',
    }
  }

  // The site may have rotated the token — persist the live one.
  if (live && live !== dbToken) {
    try {
      await db.setting.upsert({
        where: { key: SETTING_DEEPSEEK_TOKEN },
        update: { value: live },
        create: { key: SETTING_DEEPSEEK_TOKEN, value: live },
      })
    } catch {
      // never fail a completion because of the sync
    }
  }
  return { ok: true, liveToken: live || null }
}

/** Status for dashboards/health checks — masked token only. */
export async function deepseekBrowserStatus(): Promise<{
  launched: boolean
  loggedIn: boolean | null
  maskedToken: string | null
}> {
  try {
    const row = await db.setting.findUnique({ where: { key: SETTING_DEEPSEEK_TOKEN } })
    const token = (row?.value ?? '').trim()
    const masked = token ? `${token.slice(0, 4)}••••••••${token.slice(-4)}` : null
    if (!ctxPromise) return { launched: false, loggedIn: null, maskedToken: masked }
    const ctx = await ctxPromise
    const page = await getPage(ctx)
    const live = await page.evaluate(() => window.localStorage.getItem('userToken') ?? '').catch(() => '')
    if (!live) return { launched: true, loggedIn: false, maskedToken: masked }
    const code = await page.evaluate(async (tok) => {
      try {
        const res = await fetch('/api/v0/users/current', { headers: { authorization: `Bearer ${tok}` } })
        const j = (await res.json()) as { code?: number }
        return j.code ?? -1
      } catch {
        return -2
      }
    }, live)
    return { launched: true, loggedIn: code === 0, maskedToken: masked }
  } catch {
    return { launched: false, loggedIn: null, maskedToken: null }
  }
}

// ------------------------------------------------------------------ mutex

let tail: Promise<unknown> = Promise.resolve()

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn, fn)
  tail = run.catch(() => {}) // keep the chain alive no matter what
  return run
}

// ------------------------------------------------------------------ completion

const encoder = new TextEncoder()

/** Wrap one text delta as a DeepSeek patch-protocol SSE line pair. */
function patchLine(delta: string): Uint8Array[] {
  return [encoder.encode(`data: ${JSON.stringify({ p: 'response/content', o: 'APPEND', v: delta })}\n\n`)]
}

export interface BrowserCallOpts {
  token: string
  prompt: string
  thinking: boolean
}

/**
 * Run one completion through the real UI and stream the answer as DeepSeek
 * patch-protocol SSE bytes (so direct-mode parsing consumes it unchanged).
 */
export async function browserCompletionStream(opts: BrowserCallOpts): Promise<ReadableStream<Uint8Array>> {
  return withLock(async () => {
    const login = await ensureDeepseekLogin(opts.token)
    if (!login.ok || !login.liveToken) throw new Error(login.reason ?? 'DeepSeek browser session not logged in')
    const token = login.liveToken

    const ctx = await getContext()
    const page = await getPage(ctx)

    // 1) Fresh chat session via in-page API (no PoW needed for this endpoint).
    const sessionId = await page.evaluate(async (tok) => {
      const res = await fetch('/api/v0/chat_session/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
        body: JSON.stringify({}),
      })
      const j = (await res.json()) as { code?: number; data?: { biz_data?: { chat_session?: { id?: string }; id?: string } } }
      return j.code === 0 ? (j.data?.biz_data?.chat_session?.id ?? j.data?.biz_data?.id ?? null) : null
    }, token)
    if (!sessionId) throw new Error('DeepSeek web session creation failed inside the browser')

    await page.goto(`https://chat.deepseek.com/a/chat/s/${sessionId}`, {
      waitUntil: 'domcontentloaded',
      timeout: NAV_TIMEOUT_MS,
    })
    await page.waitForTimeout(1_200)

    // 2) Optional DeepThink toggle for the reasoner variant.
    if (opts.thinking) {
      for (const label of ['DeepThink (R1)', 'DeepThink']) {
        try {
          const btn = page.getByText(label, { exact: false }).first()
          await btn.click({ timeout: 3_000 })
          break
        } catch {
          // toggle optional — chat works without it
        }
      }
    }

    // 3) Fill the composer and submit.
    const composer = page.locator('#chat-input, textarea, [contenteditable="true"]').first()
    await composer.fill(opts.prompt)
    await composer.press('Enter', { delay: 30 })
    // Submit fallback: some builds need the send button instead of Enter.
    const submitted = await page
      .waitForSelector('.ds-markdown--block, [class*="ds-markdown"]', { timeout: 6_000 })
      .then(() => true)
      .catch(() => false)
    if (!submitted) {
      for (const sel of ['[aria-label*="send" i]', 'button[class*="send" i]', 'button:has(div.ds-icon-button)']) {
        try {
          await page.locator(sel).last().click({ timeout: 2_000 })
          break
        } catch {
          // next selector
        }
      }
    }

    // 4) Poll the LAST markdown node and diff → deltas.
    let last = 0 // chars emitted so far
    let lastChange = Date.now()
    let sawAny = false
    let toast = ''

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ v: { browser: true } })}\n\n`))
        const deadline = Date.now() + ANSWER_TIMEOUT_MS
        try {
          for (;;) {
            if (Date.now() > deadline) throw new Error('DeepSeek browser answer timed out')
            await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))

            const snap = await page.evaluate(() => {
              const blocks = document.querySelectorAll('.ds-markdown--block, [class*="ds-markdown"]')
              const el = blocks[blocks.length - 1]
              const text = el ? (el as HTMLElement).innerText : ''
              const toastEl = document.querySelector('[class*="toast"], [class*="Toast"]')
              return { text, toast: toastEl ? (toastEl as HTMLElement).innerText.slice(0, 200) : '' }
            })
            if (snap.toast && !snap.text) toast = snap.toast

            const text = snap.text ?? ''
            if (text.length > last) {
              const delta = text.slice(last)
              last = text.length
              sawAny = true
              lastChange = Date.now()
              for (const chunk of patchLine(delta)) controller.enqueue(chunk)
            }

            // Done = answer seen and stable for STABLE_MS, or composer freed up.
            if (sawAny && Date.now() - lastChange > STABLE_MS) break

            const composing = await page
              .evaluate(() => {
                const ta = document.querySelector('#chat-input, textarea') as HTMLTextAreaElement | null
                const stopBtn = document.querySelector('[aria-label*="stop" i], [class*="stop"]')
                return { disabled: ta?.disabled ?? false, stop: !!stopBtn && !!(stopBtn as HTMLElement).offsetParent }
              })
              .catch(() => ({ disabled: false, stop: false }))
            if (sawAny && !composing.stop && (composing.disabled || Date.now() - lastChange > STABLE_MS)) break
          }
          if (!sawAny && toast) {
            controller.enqueue(encoder.encode(`event: toast\ndata: ${JSON.stringify({ v: toast })}\n\n`))
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ p: 'response/status', v: 'FINISHED' })}\n\n`))
          controller.close()
        } catch (e) {
          controller.error(e)
        }
      },
    })

    return stream
  })
}
