'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, Loader2, Lock, MailCheck, RefreshCw, Send, ShieldCheck, Terminal } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

type Phase = 'loading' | 'claim' | 'login' | 'code'

/**
 * Owner login via one-time code delivered to the owner's webhook.
 * - claim (first run): register the webhook URL, then verify a code.
 * - login: request a code to the saved webhook, then verify it.
 * Antibot: hidden honeypot field + per-IP lockout (server side).
 */
export function LoginScreen({
  onAuthed,
  onBack,
}: {
  onAuthed: () => void
  /** Optional escape hatch back to the public guide (hidden when absent). */
  onBack?: () => void
}) {
  const [phase, setPhase] = useState<Phase>('loading')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [code, setCode] = useState('')
  const [info, setInfo] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  const honeypot = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (cooldown <= 0) return
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000)
    return () => clearTimeout(t)
  }, [cooldown])

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/session', { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        setPhase(data.setupNeeded ? 'claim' : 'login')
      } else {
        setPhase('login')
      }
    } catch {
      setPhase('login')
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(loadStatus, 0)
    return () => clearTimeout(t)
  }, [loadStatus])

  async function requestCode() {
    if (busy || cooldown > 0) return
    setError('')
    setInfo('')
    setBusy(true)
    try {
      const res = await fetch('/api/auth/otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          webhookUrl: phase === 'claim' ? webhookUrl.trim() : undefined,
          website: honeypot.current?.value ?? '',
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        setInfo(
          phase === 'claim'
            ? 'Webhook saved. A 6-digit code is waiting at your webhook — paste it below.'
            : 'Code sent — check your webhook, then enter it below.'
        )
        setPhase('code')
        setCooldown(20)
      } else {
        setError(data.error || `Request failed (${res.status}).`)
        if (typeof data.retryInSec === 'number') setCooldown(data.retryInSec)
      }
    } catch {
      setError('Network error — is the service running?')
    } finally {
      setBusy(false)
    }
  }

  async function verifyCode(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    setError('')
    setBusy(true)
    try {
      const res = await fetch('/api/auth/session', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, website: honeypot.current?.value ?? '' }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        onAuthed()
        return
      }
      setError(data.error || `Request failed (${res.status}).`)
    } catch {
      setError('Network error — is the service running?')
    } finally {
      setBusy(false)
    }
  }

  const titles: Record<Phase, { title: string; desc: string }> = {
    loading: { title: 'Console', desc: 'Checking access…' },
    claim: {
      title: 'Claim access',
      desc: 'Register the webhook that should receive your login codes (Discord, Slack, n8n, anything that accepts JSON POSTs). Paste its URL below.',
    },
    login: {
      title: 'Owner access only',
      desc: 'Request a one-time code — it lands at your webhook. Enter it here to sign in.',
    },
    code: {
      title: 'Check your webhook',
      desc: 'A 6-digit code was sent. It expires in 5 minutes and works once.',
    },
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-zinc-50 px-4">
      <div className="w-full max-w-sm space-y-3">
        <Card className="w-full shadow-sm">
        <CardHeader className="text-center pb-2">
          <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm">
            <Terminal className="h-6 w-6" />
          </div>
          <CardTitle className="text-lg">{titles[phase].title}</CardTitle>
          <CardDescription>{titles[phase].desc}</CardDescription>
        </CardHeader>
        <CardContent>
          {phase === 'loading' ? (
            <div className="flex justify-center py-6 text-zinc-400">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : (
            <div className="space-y-4">
              {/* Honeypot — hidden from humans, catnip for bots */}
              <input
                ref={honeypot}
                type="text"
                name="website"
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                className="hidden"
              />

              {phase === 'claim' && (
                <div className="space-y-1.5">
                  <Label htmlFor="webhook">Webhook URL</Label>
                  <Input
                    id="webhook"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    placeholder="https://discord.com/api/webhooks/…"
                    autoComplete="off"
                  />
                </div>
              )}

              {phase === 'code' ? (
                <form className="space-y-4" onSubmit={verifyCode}>
                  <div className="space-y-1.5">
                    <Label htmlFor="otp" className="flex items-center gap-1.5">
                      <MailCheck className="h-3.5 w-3.5 text-emerald-600" />
                      Login code
                    </Label>
                    <Input
                      id="otp"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="••••••"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      className="text-center font-mono text-lg tracking-[0.4em]"
                      autoFocus
                      required
                    />
                  </div>

                  {info && (
                    <p className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-md px-3 py-2">
                      {info}
                    </p>
                  )}
                  {error && (
                    <p className="text-xs text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">
                      {error}
                    </p>
                  )}

                  <Button
                    type="submit"
                    disabled={busy || code.length !== 6}
                    className="w-full bg-emerald-600 hover:bg-emerald-700 text-white"
                  >
                    {busy ? (
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    ) : (
                      <Lock className="h-4 w-4 mr-2" />
                    )}
                    Verify &amp; sign in
                  </Button>

                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="w-full text-zinc-500 hover:text-zinc-800"
                    disabled={busy || cooldown > 0}
                    onClick={requestCode}
                  >
                    <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                    {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
                  </Button>
                </form>
              ) : (
                <div className="space-y-4">
                  {error && (
                    <p className="text-xs text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">
                      {error}
                    </p>
                  )}
                  <Button
                    className="w-full bg-emerald-600 hover:bg-emerald-700 text-white"
                    disabled={busy || cooldown > 0 || (phase === 'claim' && !webhookUrl.trim())}
                    onClick={requestCode}
                  >
                    {busy ? (
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    ) : (
                      <Send className="h-4 w-4 mr-2" />
                    )}
                    {cooldown > 0 ? `Wait ${cooldown}s` : phase === 'claim' ? 'Save webhook & send code' : 'Send login code'}
                  </Button>
                  <p className="text-[11px] text-zinc-400 text-center leading-relaxed flex items-center justify-center gap-1">
                    <ShieldCheck className="h-3 w-3" />
                    Codes expire in 5 min · single use · 5 wrong entries locks access
                  </p>
                </div>
              )}
            </div>
          )}
        </CardContent>
        </Card>
        {onBack && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full text-zinc-400 hover:text-zinc-600"
            onClick={onBack}
          >
            <ArrowLeft className="h-3.5 w-3.5 mr-1.5" />
            Back to the guide
          </Button>
        )}
      </div>
    </div>
  )
}
