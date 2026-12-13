#!/usr/bin/env bash
# Re-launches the Cloudflare quick tunnel to localhost:3000 and prints the
# new public URL. NOTE: quick-tunnel URLs change on every restart.
# Registering the new URL is a dashboard action (owner session required):
#   Overview → "Gateway base URL" → Edit → paste the TUNNEL_URL → Save URL.
set -e
DIR="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$DIR/.tools"

if [ ! -x "$DIR/.tools/cloudflared" ]; then
  echo "Downloading cloudflared…"
  curl -sL --max-time 100 -o "$DIR/.tools/cloudflared" \
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" \
    || curl -sL --max-time 100 -o "$DIR/.tools/cloudflared" \
    "https://gh-proxy.com/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"
  chmod +x "$DIR/.tools/cloudflared"
fi

pkill -f "cloudflared tunnel" 2>/dev/null || true
nohup "$DIR/.tools/cloudflared" tunnel --url http://localhost:3000 --no-autoupdate \
  > "$DIR/.tools/tunnel.log" 2>&1 &

URL=""
for i in $(seq 1 20); do
  URL="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$DIR/.tools/tunnel.log" | head -1)"
  [ -n "$URL" ] && break
  sleep 1.5
done

if [ -z "$URL" ]; then
  echo "TUNNEL_FAILED — check $DIR/.tools/tunnel.log" >&2
  exit 1
fi

echo "TUNNEL_URL=$URL"
echo "Register it in the dashboard: Overview → Gateway base URL → Edit → paste → Save URL."
