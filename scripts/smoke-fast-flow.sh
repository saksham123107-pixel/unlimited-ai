#!/usr/bin/env bash
# End-to-end smoke: streaming + non-streaming + burst TTFB through the gateway.
KEY="sk-gw-1b584eaead315d1f7088a78ef3dd4438992bdf811d182e63"
BASE="http://localhost:3000/v1/messages"

echo "== 1) streaming request (TTFB + first content) =="
curl -sN -o /tmp/sse-body.txt -w "http=%{http_code} ttfb=%{time_starttransfer}s total=%{time_total}s\n" \
  -H "x-api-key: $KEY" -H "content-type: application/json" -H "anthropic-version: 2023-06-01" \
  -d '{"model":"prime-v1","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"Say hello in exactly 5 words."}]}' \
  "$BASE"
echo "--- SSE head (comments + first events) ---"
grep -v '^$' /tmp/sse-body.txt | head -14

echo
echo "== 2) non-streaming request =="
curl -s -o /tmp/json-body.txt -w "http=%{http_code} total=%{time_total}s\n" \
  -H "x-api-key: $KEY" -H "content-type: application/json" -H "anthropic-version: 2023-06-01" \
  -d '{"model":"prime-v1","max_tokens":32,"messages":[{"role":"user","content":"Reply with one word: ping"}]}' \
  "$BASE"
head -c 300 /tmp/json-body.txt; echo

echo
echo "== 3) qwen tier direct =="
curl -s -o /tmp/qwen-body.txt -w "http=%{http_code} total=%{time_total}s\n" \
  -H "x-api-key: $KEY" -H "content-type: application/json" -H "anthropic-version: 2023-06-01" \
  -d '{"model":"qwen-4.8","max_tokens":32,"messages":[{"role":"user","content":"Reply with one word: pong"}]}' \
  "$BASE"
head -c 300 /tmp/qwen-body.txt; echo

echo
echo "== 4) 5-way burst TTFB (streaming) =="
for i in 1 2 3 4 5; do
  curl -sN -o /dev/null -w "burst$i: ttfb=%{time_starttransfer}s http=%{http_code}\n" \
    -H "x-api-key: $KEY" -H "content-type: application/json" -H "anthropic-version: 2023-06-01" \
    -d '{"model":"prime-v1","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}' \
    "$BASE" &
done
wait
echo "== done =="
