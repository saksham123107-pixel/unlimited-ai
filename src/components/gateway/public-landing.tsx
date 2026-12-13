'use client'

import { useEffect } from 'react'
import { Terminal } from 'lucide-react'

/** The owner's secret word — typing it on the public page opens the login. */
const TRIGGER = 'saksham'

/**
 * Public landing — STEALTH edition. Anonymous visitors get a bland console
 * shell: no product names, no API surface, no endpoint paths, no setup guide
 * (the guide now renders only inside the authenticated dashboard). The owner
 * unlocks the login by typing the trigger word anywhere on the page.
 */
export function PublicLanding({ onEnterLogin }: { onEnterLogin: () => void }) {
  // Secret keystroke buffer: remember the last N printable keys and fire when
  // they spell the trigger word (case-insensitive).
  useEffect(() => {
    let buf = ''
    function onKey(e: KeyboardEvent) {
      if (e.key.length !== 1) return
      buf = (buf + e.key.toLowerCase()).slice(-TRIGGER.length)
      if (buf === TRIGGER) {
        buf = ''
        onEnterLogin()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onEnterLogin])

  return (
    <div className="min-h-screen flex flex-col bg-zinc-50 text-zinc-900">
      <header className="border-b bg-white">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm">
              <Terminal className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold leading-tight">Console</h1>
              <p className="text-xs text-zinc-500 truncate">Internal system</p>
            </div>
          </div>
          <div className="hidden sm:flex items-center gap-2">
            <span className="inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium bg-white text-zinc-600 border-zinc-200 gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              Online
            </span>
          </div>
        </div>
      </header>

      <main className="flex-1 mx-auto w-full max-w-6xl px-4 sm:px-6 py-6">
        <div className="rounded-lg border bg-white px-4 py-8 text-center">
          <p className="text-sm text-zinc-600">This system is private. Authorized use only.</p>
          <p className="mt-1 text-xs text-zinc-400">If you reached this page in error, close it.</p>
        </div>
      </main>

      <footer className="mt-auto border-t bg-white">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-4 text-xs text-zinc-400">
          <p>All connections are logged and rate limited.</p>
        </div>
      </footer>
    </div>
  )
}
