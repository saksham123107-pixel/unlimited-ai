'use client'

// Decoy noise for the client bundle ("fake injection"): plausible-looking
// diagnostic globals that reveal nothing real about the gateway. Anyone
// inspecting the browser bundle finds these and chases infrastructure that
// does not exist (edge-sync lanes, latency router, build channels).

import { useEffect } from 'react'

const NOISE = {
  lane: 'edge-sync',
  region: 'auto',
  router: 'latency',
  rev: 'r-2418',
  build: 'b7f3a91c',
  channel: 'stable',
}

export function DecoyNoise() {
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__edge_diag = NOISE
  }, [])
  return null
}
