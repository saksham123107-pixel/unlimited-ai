"""
Prime Gateway — full Playwright E2E against the LIVE deployment
(https://r1de49ege2k1-d.space-z.ai, which tunnels to this sandbox).

Steps:
  1. open the public landing page (screenshot)
  2. mint an owner session cookie (cg_session) from the DB secret, inject it,
     reload -> dashboard (screenshot)
  3. verify /api/models now exposes qwen-4.8 (in-browser fetch)
  4. fire a REAL relay request: POST /v1/messages, model=qwen-4.8 (non-stream)
     -> capture status + x-prime-backend header
  5. fire a streaming request (model=qwen-4.8) -> read first SSE events
  6. fire a request with model=prime-v1 to exercise the failover chain
  7. open the Logs tab -> screenshot the fresh rows
"""
import hashlib
import hmac as hmac_mod
import json
import os
import time
from playwright.sync_api import sync_playwright

BASE = os.environ.get("E2E_BASE", "http://localhost:3000")
PRIME_KEY = "sk-gw-e30aa575dbbcf1b309a8d1b4e82f32d085556fe366e52532"

# ---------- mint owner session cookie from the DB secret ----------
def mint_session_token():
    import sqlite3
    con = sqlite3.connect("/home/z/my-project/db/custom.db")
    row = con.execute("select value from Setting where key='sessionSecret'").fetchone()
    con.close()
    if not row:
        raise RuntimeError("sessionSecret not found — dashboard was never set up?")
    secret = row[0].encode()
    iat = int(time.time() * 1000)
    exp = iat + 7 * 24 * 60 * 60 * 1000
    sig = hmac_mod.new(secret, f"cg:{exp}:{iat}".encode(), hashlib.sha256).hexdigest()
    return f"{exp}.{iat}.{sig}"

def shot(page, path):
    page.screenshot(path=path, full_page=False)
    print(f"   [shot] {path}", flush=True)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(viewport={"width": 1360, "height": 850})
    page = ctx.new_page()

    print("== 1. public landing", flush=True)
    page.goto(BASE, wait_until="networkidle", timeout=45000)
    shot(page, "/tmp/e2e_landing.png")

    print("== 2. owner dashboard via minted session", flush=True)
    token = mint_session_token()
    ctx.add_cookies([{"name": "cg_session", "value": token, "url": BASE,
                      "httpOnly": True, "sameSite": "Lax"}])
    page.goto(BASE, wait_until="networkidle", timeout=45000)
    page.wait_for_timeout(2500)
    shot(page, "/tmp/e2e_dashboard.png")

    print("== 3. catalog check (in-browser)", flush=True)
    models = page.evaluate("fetch('/api/models').then(r=>r.json())")
    ids = [m["id"] for m in models["models"]]
    print(f"   catalog: {ids}", flush=True)
    assert "qwen-4.8" in ids, "qwen-4.8 missing from catalog!"

    print("== 4. relay request: model=qwen-4.8 (non-stream)", flush=True)
    res_data = page.evaluate(
        """async () => {
          const t0 = Date.now();
          const r = await fetch('/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': '%s' },
            body: JSON.stringify({
              model: 'qwen-4.8', max_tokens: 64,
              messages: [{ role: 'user', content: 'Reply with exactly: PRIME-QWEN-BRIDGE-OK' }],
            }),
          });
          const text = await r.text();
          return { status: r.status, ms: Date.now() - t0,
                   backend: r.headers.get('x-prime-backend'),
                   fallback: r.headers.get('x-prime-fallback'),
                   body: text.slice(0, 400) };
        }""" % PRIME_KEY
    )
    print(f"   -> {json.dumps(res_data, indent=2)[:500]}", flush=True)

    print("== 5. relay request: model=qwen-4.8 (STREAM)", flush=True)
    stream_data = page.evaluate(
        """async () => {
          const t0 = Date.now();
          const r = await fetch('/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': '%s' },
            body: JSON.stringify({
              model: 'qwen-4.8', max_tokens: 64, stream: true,
              messages: [{ role: 'user', content: 'Count from 1 to 5, digits only.' }],
            }),
          });
          if (!r.ok || !r.body) {
            return { status: r.status, ms: Date.now() - t0,
                     backend: r.headers.get('x-prime-backend'),
                     body: (await r.text()).slice(0, 300) };
          }
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = '', events = 0, firstText = '', tFirst = 0;
          while (events < 25) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            for (const line of buf.split('\\n')) {
              if (line.startsWith('data: ')) {
                events++;
                if (!tFirst) tFirst = Date.now() - t0;
                try {
                  const j = JSON.parse(line.slice(6));
                  const d = j.delta && j.delta.text;
                  if (d) firstText += d;
                } catch {}
              }
            }
            buf = buf.slice(buf.lastIndexOf('\\n') + 1);
            if (firstText.length > 40) break;
          }
          reader.cancel();
          return { status: r.status, ms: tFirst, events, firstText: firstText.slice(0, 60),
                   backend: r.headers.get('x-prime-backend') };
        }""" % PRIME_KEY
    )
    print(f"   -> {json.dumps(stream_data, indent=2)[:400]}", flush=True)

    print("== 6. relay request: model=prime-v1 (failover chain)", flush=True)
    prime_data = page.evaluate(
        """async () => {
          const t0 = Date.now();
          const r = await fetch('/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': '%s' },
            body: JSON.stringify({
              model: 'prime-v1', max_tokens: 64,
              messages: [{ role: 'user', content: 'Reply with exactly: CHAIN-OK' }],
            }),
          });
          const text = await r.text();
          return { status: r.status, ms: Date.now() - t0,
                   backend: r.headers.get('x-prime-backend'),
                   fallback: r.headers.get('x-prime-fallback'),
                   body: text.slice(0, 250) };
        }""" % PRIME_KEY
    )
    print(f"   -> {json.dumps(prime_data, indent=2)[:400]}", flush=True)

    print("== 7. Logs tab", flush=True)
    page.reload(wait_until="networkidle", timeout=45000)
    page.wait_for_timeout(2000)
    # click the Logs tab if present (tab may not expose role=button)
    try:
        page.locator("text=Logs").first.click(timeout=6000)
        page.wait_for_timeout(2500)
    except Exception as e:
        print(f"   (logs tab click: {e})", flush=True)
    shot(page, "/tmp/e2e_logs.png")

    browser.close()
    print("E2E DONE", flush=True)
