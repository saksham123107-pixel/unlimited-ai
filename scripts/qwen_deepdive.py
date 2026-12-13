"""
Deep-dive: dump /api/v2/configs/, search JS bundle for completions endpoint
and visitor/guest auth logic.
"""
import json
import re
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(
        viewport={"width": 1280, "height": 800},
        user_agent="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
    )
    page = ctx.new_page()
    page.goto("https://chat.qwen.ai", wait_until="networkidle", timeout=45000)

    configs = page.evaluate(
        "fetch('/api/v2/configs/', {credentials:'include'}).then(r => r.text())"
    )
    with open("/tmp/qwen_configs.json", "w") as f:
        f.write(configs)
    print("configs bytes:", len(configs))
    for kw in ("visitor", "guest", "anonymous", "visitor_active", "login_required", "chat_enabled"):
        for m in re.finditer(kw, configs, re.I):
            s = max(0, m.start() - 120)
            print(f"  [{kw}] ...{configs[s:m.end() + 180]}...")
            break  # first hit per keyword

    # fetch the JS bundle and grep for endpoint paths
    js = page.evaluate(
        "fetch('https://assets.alicdn.com/g/qwenweb/qwen-chat-fe/0.3.38/js/main.js').then(r => r.text())"
    )
    with open("/tmp/qwen_main.js", "w") as f:
        f.write(js)
    print("main.js bytes:", len(js))
    pats = ["chat/completions", "completions", "visitor", "guest", "auths/", "x-request-id", "bx-v", "acw", "x-fe-sign", "sign", "Bearer"]
    for pat in pats:
        hits = [m.start() for m in re.finditer(re.escape(pat), js)]
        print(f"  pattern '{pat}': {len(hits)} hits")
        for h in hits[:3]:
            s = max(0, h - 150)
            snippet = js[s:h + 220].replace("\n", " ")
            print(f"      ...{snippet}...")
    browser.close()
