"""
Capture Qwen Chat's network handshake with Playwright:
- every request to auth.qwen.ai / chat.qwen.ai/api with headers + POST bodies
- identifies how an anonymous visitor mints a token and which endpoint
  the frontend would use for chat completions.
"""
import json
import sys
from playwright.sync_api import sync_playwright

captured = []

def on_request(req):
    url = req.url
    if any(k in url for k in ("auth.qwen.ai", "chat.qwen.ai/api")):
        entry = {
            "method": req.method,
            "url": url,
            "headers": {k: v for k, v in req.headers.items()
                        if k.lower() in ("authorization", "x-request-id", "content-type",
                                         "user-agent", "x-accel-server-time", "cookie", "referer")},
        }
        try:
            if req.post_data:
                entry["post_data"] = req.post_data[:600]
        except Exception:
            pass
        captured.append(entry)
        print(f">> {req.method} {url}", flush=True)
        if "authorization" in entry["headers"]:
            print(f"   auth: {entry['headers']['authorization'][:60]}...", flush=True)

def on_response(resp):
    url = resp.url
    if any(k in url for k in ("auth.qwen.ai", "chat.qwen.ai/api")):
        try:
            body = resp.text()
            print(f"<< {resp.status} {url}\n   {body[:400]}", flush=True)
        except Exception as e:
            print(f"<< {resp.status} {url} (body unreadable: {e})", flush=True)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(
        viewport={"width": 1280, "height": 800},
        user_agent="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
    )
    page = ctx.new_page()
    page.on("request", on_request)
    page.on("response", on_response)

    page.goto("https://chat.qwen.ai", wait_until="networkidle", timeout=45000)
    print("\n--- page loaded, dumping captured auth handshake ---", flush=True)

    # try typing + Enter to see if guest send fires a completions call
    try:
        page.wait_for_selector("textarea, [contenteditable='true']", timeout=10000)
        box = page.locator("textarea, [contenteditable='true']").first
        box.click()
        box.type("Reply with exactly: PRIME-QWEN-BRIDGE-OK")
        page.keyboard.press("Enter")
        page.wait_for_timeout(9000)
        # grab page text to see if a reply streamed in
        txt = page.locator("main").inner_text()
        print("\n--- MAIN CONTENT AFTER SEND ---\n", txt[:1200], flush=True)
    except Exception as e:
        print("send attempt failed:", e, flush=True)

    with open("/tmp/qwen_capture.json", "w") as f:
        json.dump(captured, f, indent=2)
    print(f"\ncaptured {len(captured)} requests -> /tmp/qwen_capture.json", flush=True)
    browser.close()
