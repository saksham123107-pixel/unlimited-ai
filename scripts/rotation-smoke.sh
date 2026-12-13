#!/usr/bin/env bash
# Rotation smoke: wait for upstream to be healthy, then prove credential shift.
# Request A: fresh pool → hosted first → fast success.
# Request B: immediately after → owner-1 (mock 429) picked first → shift to hosted → success ~1.2s.
# Request C: owner-1 cooling → hosted → fast.
KEY="sk-gw-1b584eaead315d1f7088a78ef3dd4438992bdf811d182e63"
BASE="http://localhost:3000/v1/messages"

echo "== waiting for upstream window to roll (probe every 12s, max 8 tries) =="
for i in $(seq 1 8); do
  if bun run scripts/health-probe.ts 2>/dev/null | head -1 | grep -q "^OK"; then
    echo "upstream healthy after try $i"; break
  fi
  echo "try $i: still saturated, waiting…"; sleep 12
done

echo
echo "== Request A (fresh pool → hosted) =="
curl -sN -o /tmp/rotA.txt -w "A: http=%{http_code} total=%{time_total}s\n" \
  -H "x-api-key: $KEY" -H "content-type: application/json" -H "anthropic-version: 2023-06-01" \
  -d '{"model":"prime-v1","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"Reply with one word: ok"}]}' \
  "$BASE"
grep -m1 "prime backend" /tmp/rotA.txt || head -c 300 /tmp/rotA.txt

echo
echo "== Request B (owner-1 mock 429 → shift to hosted) =="
curl -sN -o /tmp/rotB.txt -w "B: http=%{http_code} total=%{time_total}s\n" \
  -H "x-api-key: $KEY" -H "content-type: application/json" -H "anthropic-version: 2023-06-01" \
  -d '{"model":"prime-v1","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"Reply with one word: ok"}]}' \
  "$BASE"
grep -m1 "prime backend" /tmp/rotB.txt || head -c 300 /tmp/rotB.txt

echo
echo "== Request C (owner-1 cooling → hosted directly) =="
curl -sN -o /tmp/rotC.txt -w "C: http=%{http_code} total=%{time_total}s\n" \
  -H "x-api-key: $KEY" -H "content-type: application/json" -H "anthropic-version: 2023-06-01" \
  -d '{"model":"prime-v1","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"Reply with one word: ok"}]}' \
  "$BASE"
grep -m1 "prime backend" /tmp/rotC.txt || head -c 300 /tmp/rotC.txt
