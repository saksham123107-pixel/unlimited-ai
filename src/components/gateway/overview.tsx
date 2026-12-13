'use client'

import { useCallback, useEffect, useState } from 'react'
import { CloudCog, Eye, EyeOff, KeyRound, Link2, Pencil, RefreshCw, RotateCw, Server, ShieldCheck, Terminal, Zap } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'
import { CopyButton } from '@/components/gateway/copy-button'
import { useToast } from '@/hooks/use-toast'
import type { TabKey } from '@/components/gateway/gateway-app'

interface Stats {
  totalRequests: number
  activeKeys: number
  tokensTotal: number
  requests24h: number
  tokens24h: number
}

export function OverviewPanel({
  effectiveBase,
  customBase,
  onCustomBaseChange,
  onNavigate,
}: {
  effectiveBase: string
  customBase: string | null
  onCustomBaseChange: (url: string | null) => void
  onNavigate: (tab: TabKey) => void
}) {
  const [stats, setStats] = useState<Stats | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [webhook, setWebhook] = useState<string | null>(null)
  const [webhookEditing, setWebhookEditing] = useState(false)
  const [webhookDraft, setWebhookDraft] = useState('')
  const [webhookBusy, setWebhookBusy] = useState(false)
  interface PoolCred {
    id: string
    label: string
    kind: string
    masked: string | null
    healthy: boolean
    cooldownMs: number
    recentRateLimits: number
  }
  const [upstream, setUpstream] = useState<{
    set: boolean
    masked: string | null
    baseUrl: string | null
    keysCount?: number
    hosts?: string
    hostsCount?: number
    ollamaHosts?: string
    ollamaHostsCount?: number
    pool?: PoolCred[]
  } | null>(null)
  const [upstreamEditing, setUpstreamEditing] = useState(false)
  const [upstreamKeyDraft, setUpstreamKeyDraft] = useState('')
  const [upstreamBaseDraft, setUpstreamBaseDraft] = useState('')
  const [upstreamKeysDraft, setUpstreamKeysDraft] = useState('')
  const [upstreamHostsDraft, setUpstreamHostsDraft] = useState('')
  const [ollamaHostsDraft, setOllamaHostsDraft] = useState('')
  const [upstreamBusy, setUpstreamBusy] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [deepseek, setDeepseek] = useState<{
    set: boolean
    masked: string | null
    mode: 'official' | 'web' | null
  } | null>(null)
  const [deepseekEditing, setDeepseekEditing] = useState(false)
  const [deepseekDraft, setDeepseekDraft] = useState('')
  const [deepseekBusy, setDeepseekBusy] = useState(false)
  const [showDsKey, setShowDsKey] = useState(false)
  const { toast } = useToast()

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/logs')
      if (res.ok) {
        const data = await res.json()
        setStats(data.stats)
      }
    } catch {
      // ignore
    }
  }, [])

  const loadWebhook = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/webhook')
      if (res.ok) {
        const data = await res.json()
        setWebhook(data.webhook ?? null)
      }
    } catch {
      // ignore
    }
  }, [])

  const loadUpstream = useCallback(async () => {
    try {
      const res = await fetch('/api/settings')
      if (res.ok) {
        const data = await res.json()
        setUpstream(data.upstream ?? null)
        setDeepseek(data.deepseek ?? null)
      }
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => {
      load()
      loadWebhook()
      loadUpstream()
    }, 0)
    return () => clearTimeout(t)
  }, [load, loadWebhook, loadUpstream])

  async function saveBaseUrl(url: string) {
    setSaving(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: url }),
      })
      const data = await res.json()
      if (res.ok) {
        onCustomBaseChange(data.baseUrl ?? null)
        setEditing(false)
        toast({
          title: data.baseUrl ? 'Base URL updated' : 'Base URL reset',
          description: data.baseUrl ?? 'Using this page’s address again.',
        })
      } else {
        toast({ title: 'Invalid URL', description: data.error, variant: 'destructive' })
      }
    } finally {
      setSaving(false)
    }
  }

  async function saveWebhookUrl() {
    setWebhookBusy(true)
    try {
      const res = await fetch('/api/auth/webhook', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhookUrl: webhookDraft.trim() }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        setWebhook(data.webhook ?? null)
        setWebhookEditing(false)
        toast({ title: 'Login webhook updated' })
      } else {
        toast({ title: 'Invalid webhook URL', description: data.error, variant: 'destructive' })
      }
    } finally {
      setWebhookBusy(false)
    }
  }

  async function saveUpstreamKey(clear = false) {
    setUpstreamBusy(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          upstreamApiKey: clear ? '' : upstreamKeyDraft.trim(),
          ...(clear || !upstreamBaseDraft.trim() ? {} : { upstreamBaseUrl: upstreamBaseDraft.trim() }),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        setUpstream(data.upstream ?? null)
        setUpstreamEditing(false)
        setUpstreamKeyDraft('')
        setUpstreamBaseDraft('')
        setShowKey(false)
        toast({
          title: clear ? 'Using built-in upstream key' : 'Upstream API key saved',
          description: clear ? 'Relay traffic now uses the environment key again.' : 'All relay traffic now authenticates with this key.',
        })
      } else {
        toast({ title: 'Could not save key', description: data.error, variant: 'destructive' })
      }
    } finally {
      setUpstreamBusy(false)
    }
  }

  async function saveDeepseekToken(save: boolean) {
    setDeepseekBusy(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deepseekToken: save ? deepseekDraft.trim() : '' }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        setDeepseek(data.deepseek ?? null)
        setDeepseekEditing(false)
        setDeepseekDraft('')
        setShowDsKey(false)
        toast({
          title: save ? 'DeepSeek token saved' : 'DeepSeek token removed',
          description: save
            ? `deepseek-chat / deepseek-reasoner now serve via DeepSeek (${data.deepseek?.mode ?? 'web'} token).`
            : 'DeepSeek models will return a clear error until a token is set again.',
        })
      } else {
        toast({ title: 'Could not save DeepSeek token', description: data.error, variant: 'destructive' })
      }
    } finally {
      setDeepseekBusy(false)
    }
  }

  async function saveUpstreamKeys(save: boolean) {
    setUpstreamBusy(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upstreamApiKeys: save ? upstreamKeysDraft.trim() : '' }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        await loadUpstream()
        setUpstreamEditing(false)
        setUpstreamKeysDraft('')
        toast({
          title: save ? 'Rotation pool updated' : 'Extra keys removed',
          description: save
            ? 'Relay traffic now rotates across the hosted backend plus your keys.'
            : 'Relay traffic now uses the hosted backend (plus the single key if set).',
        })
      } else {
        toast({ title: 'Could not save keys', description: data.error, variant: 'destructive' })
      }
    } finally {
      setUpstreamBusy(false)
    }
  }

  // Z.ai host pool (host-a / host-b …): when one host gets high usage / busy,
  // calls shift to the next healthy host — and bounce back once it recovers.
  async function saveUpstreamHosts(save: boolean) {
    setUpstreamBusy(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upstreamHosts: save ? upstreamHostsDraft.trim() : '' }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        await loadUpstream()
        setUpstreamEditing(false)
        setUpstreamHostsDraft('')
        toast({
          title: save ? 'Host pool updated' : 'Extra hosts removed',
          description: save
            ? `Z.ai traffic now bounces across ${data.upstream?.hostsCount ?? 0} extra host(s) when one is busy.`
            : 'Z.ai traffic now uses the built-in host only.',
        })
      } else {
        toast({ title: 'Could not save hosts', description: data.error, variant: 'destructive' })
      }
    } finally {
      setUpstreamBusy(false)
    }
  }

  // Prime (Ollama) host pool: when one host is busy/hung, calls shift to the
  // next healthy host — and bounce back once it recovers.
  async function saveOllamaHosts(save: boolean) {
    setUpstreamBusy(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ollamaHosts: save ? ollamaHostsDraft.trim() : '' }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        await loadUpstream()
        setUpstreamEditing(false)
        setOllamaHostsDraft('')
        toast({
          title: save ? 'Prime host pool updated' : 'Prime hosts removed',
          description: save
            ? `prime-nolimit / prime-gemma now bounce across ${data.upstream?.ollamaHostsCount ?? 0} host(s) when one is busy.`
            : 'Prime models now use the default tunnel host only.',
        })
      } else {
        toast({ title: 'Could not save prime hosts', description: data.error, variant: 'destructive' })
      }
    } finally {
      setUpstreamBusy(false)
    }
  }

  async function sendTestCode() {
    setWebhookBusy(true)
    try {
      const res = await fetch('/api/auth/otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) {
        toast({ title: 'Test code sent', description: 'Check your webhook for a 6-digit code.' })
      } else {
        toast({ title: 'Could not send', description: data.error, variant: 'destructive' })
      }
    } finally {
      setWebhookBusy(false)
    }
  }

  const steps = [
    {
      icon: Server,
      title: '1. Copy your base URL',
      body: 'This gateway speaks the Anthropic Messages API as model glm-5.3. Point your tunnel here or use this page’s address.',
      action: <CopyButton value={effectiveBase} label="Base URL" />,
    },
    {
      icon: KeyRound,
      title: '2. Create an API key',
      body: 'Generate a key in the API Keys tab and pick its rate limit (requests per minute).',
      action: (
        <Button size="sm" variant="outline" onClick={() => onNavigate('keys')}>
          Open API Keys
        </Button>
      ),
    },
    {
      icon: Terminal,
      title: '3. Connect your IDE',
      body: 'Works with Claude Code, Cline, Roo Code, Kilo Code, Zed, Continue and more — set the base URL + key, pick glm-5.3. Exact steps per IDE live in the guide.',
      action: (
        <Button size="sm" variant="outline" onClick={() => onNavigate('guide')}>
          Open setup guide
        </Button>
      ),
    },
  ]

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                Gateway base URL
                {customBase && (
                  <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-700">
                    tunnel active
                  </Badge>
                )}
              </CardTitle>
              <CardDescription>
                Use this as <code className="font-mono text-xs">ANTHROPIC_BASE_URL</code> — no{' '}
                <code className="font-mono text-xs">/v1</code> suffix.
              </CardDescription>
            </div>
            {!editing && (
              <Button
                size="sm"
                variant="ghost"
                className="text-zinc-500 hover:text-zinc-800"
                onClick={() => {
                  setDraft(customBase ?? '')
                  setEditing(true)
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
                <span className="ml-1.5">{customBase ? 'Edit' : 'Use tunnel'}</span>
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {editing ? (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault()
                if (!saving) saveBaseUrl(draft)
              }}
            >
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="https://your-tunnel.example.com  (leave empty to reset to this page's URL)"
                aria-label="Custom base URL"
                autoFocus
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  size="sm"
                  disabled={saving}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white"
                >
                  <Link2 className="h-3.5 w-3.5 mr-1.5" />
                  {saving ? 'Saving…' : 'Save URL'}
                </Button>
                {customBase && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saving}
                    onClick={() => saveBaseUrl('')}
                  >
                    <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                    Reset to this page
                  </Button>
                )}
                <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
              </div>
              <p className="text-xs text-zinc-500">
                Running Claude Code from another network? Put a tunnel (ngrok, Cloudflare, Tailscale
                funnel…) in front of this page and paste its public URL here — the dashboard, guide
                and copy buttons will all use it.
              </p>
            </form>
          ) : (
            <>
              <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                <code className="flex-1 rounded-lg border bg-zinc-50 px-3 py-2.5 font-mono text-sm break-all">
                  {effectiveBase}
                </code>
                <CopyButton value={effectiveBase} label="Base URL" />
              </div>
              <p className="mt-3 text-xs text-zinc-500">
                Relay endpoint: <span className="font-mono">{effectiveBase}/v1/messages</span> —
                Anthropic Messages API, streaming and tool calls supported.
              </p>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            Login webhook
          </CardTitle>
          <CardDescription>
            Your one-time login codes are sent here. Only someone who can read this webhook (you)
            can sign in — there is no password to steal.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {webhookEditing ? (
            <div className="space-y-3">
              <Input
                value={webhookDraft}
                onChange={(e) => setWebhookDraft(e.target.value)}
                placeholder="https://discord.com/api/webhooks/…"
                aria-label="Webhook URL"
                autoFocus
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={webhookBusy}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white"
                  onClick={saveWebhookUrl}
                >
                  {webhookBusy ? 'Saving…' : 'Save webhook'}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setWebhookEditing(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <code className="flex-1 rounded-lg border bg-zinc-50 px-3 py-2.5 font-mono text-sm break-all">
                {webhook ?? 'not set'}
              </code>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-zinc-500 hover:text-zinc-800"
                  onClick={() => {
                    setWebhookDraft('')
                    setWebhookEditing(true)
                  }}
                >
                  <Pencil className="h-3.5 w-3.5" />
                  <span className="ml-1.5">Change</span>
                </Button>
                <Button size="sm" variant="outline" disabled={webhookBusy} onClick={sendTestCode}>
                  Send test code
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <CloudCog className="h-4 w-4 text-emerald-600" />
            Upstream API key
          </CardTitle>
          <CardDescription>
            The secret this gateway uses to reach the model backend for every relay request. Paste
            your own key, or leave it off to use the built-in one. It is stored server-side and
            never shown in full again.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {upstreamEditing ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="upstream-key">API key</Label>
                <div className="relative">
                  <Input
                    id="upstream-key"
                    type={showKey ? 'text' : 'password'}
                    value={upstreamKeyDraft}
                    onChange={(e) => setUpstreamKeyDraft(e.target.value)}
                    placeholder="Paste your API key"
                    autoComplete="off"
                    className="pr-10 font-mono"
                    autoFocus
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={showKey ? 'Hide key' : 'Show key'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700"
                    onClick={() => setShowKey((v) => !v)}
                  >
                    {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="upstream-base">API base URL (optional)</Label>
                <Input
                  id="upstream-base"
                  value={upstreamBaseDraft}
                  onChange={(e) => setUpstreamBaseDraft(e.target.value)}
                  placeholder="Leave empty to inherit the environment's endpoint"
                  autoComplete="off"
                  className="font-mono"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={upstreamBusy || !upstreamKeyDraft.trim()}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white"
                  onClick={() => saveUpstreamKey(false)}
                >
                  {upstreamBusy ? 'Saving…' : 'Save key'}
                </Button>
                {upstream?.set && (
                  <Button size="sm" variant="outline" disabled={upstreamBusy} onClick={() => saveUpstreamKey(true)}>
                    Remove key
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setUpstreamEditing(false)}>
                  Cancel
                </Button>
              </div>
              <p className="text-xs text-zinc-500">
                Changing the key takes effect on the next request. If a key is revoked upstream,
                relay calls will fail until you save a fresh one.
              </p>
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <code className="flex-1 rounded-lg border bg-zinc-50 px-3 py-2.5 font-mono text-sm break-all">
                {upstream?.set ? (upstream.masked ?? '••••') : 'not set — using built-in key'}
              </code>
              <Button
                size="sm"
                variant="ghost"
                className="text-zinc-500 hover:text-zinc-800"
                onClick={() => {
                  setUpstreamKeyDraft('')
                  setUpstreamBaseDraft(upstream?.baseUrl ?? '')
                  setShowKey(false)
                  setUpstreamEditing(true)
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
                <span className="ml-1.5">{upstream?.set ? 'Replace key' : 'Set key'}</span>
              </Button>
            </div>
          )}

          {/* Backend rotation pool */}
          <div className="mt-5 border-t pt-4">
            <div className="flex items-center gap-2 mb-1">
              <RotateCw className="h-3.5 w-3.5 text-emerald-600" />
              <span className="text-sm font-medium">Backend rotation pool</span>
            </div>
            <p className="text-xs text-zinc-500 mb-3">
              When one backend gets rate-limited or shows high usage, relay calls instantly shift to
              the next healthy one. Add extra keys (one per line, optionally
              <code className="mx-1 rounded bg-zinc-100 px-1 py-0.5 font-mono">apiKey|baseUrl</code>)
              or extra Z.ai hosts below — if host-a is busy, host-b serves; if host-b gets busy,
              traffic bounces back to host-a.
            </p>
            {upstreamEditing ? (
              <div className="space-y-2">
                <Label htmlFor="upstream-keys" className="text-xs text-zinc-600">
                  Extra API keys
                </Label>
                <Textarea
                  id="upstream-keys"
                  value={upstreamKeysDraft}
                  onChange={(e) => setUpstreamKeysDraft(e.target.value)}
                  placeholder={'sk-your-second-key\nsk-your-third-key|https://other-endpoint.example.com'}
                  rows={3}
                  className="font-mono text-xs"
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={upstreamBusy || !upstreamKeysDraft.trim()}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                    onClick={() => saveUpstreamKeys(true)}
                  >
                    {upstreamBusy ? 'Saving…' : 'Save keys'}
                  </Button>
                  {(upstream?.keysCount ?? 0) > 0 && (
                    <Button size="sm" variant="outline" disabled={upstreamBusy} onClick={() => saveUpstreamKeys(false)}>
                      Remove extra keys
                    </Button>
                  )}
                </div>
                <Label htmlFor="upstream-hosts" className="text-xs text-zinc-600 pt-1">
                  Z.ai hosts (host-a / host-b load pool — one URL per line)
                </Label>
                <Textarea
                  id="upstream-hosts"
                  value={upstreamHostsDraft}
                  onChange={(e) => setUpstreamHostsDraft(e.target.value)}
                  placeholder={'https://host-a.z-ai.example.com\nhttps://host-b.z-ai.example.com'}
                  rows={3}
                  className="font-mono text-xs"
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={upstreamBusy || !upstreamHostsDraft.trim()}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                    onClick={() => saveUpstreamHosts(true)}
                  >
                    {upstreamBusy ? 'Saving…' : 'Save hosts'}
                  </Button>
                  {(upstream?.hostsCount ?? 0) > 0 && (
                    <Button size="sm" variant="outline" disabled={upstreamBusy} onClick={() => saveUpstreamHosts(false)}>
                      Remove extra hosts
                    </Button>
                  )}
                </div>
                <Label htmlFor="ollama-hosts" className="text-xs text-zinc-600 pt-1">
                  Prime (Ollama) hosts (host-a / host-b pool for prime-nolimit / prime-gemma — one URL per line)
                </Label>
                <Textarea
                  id="ollama-hosts"
                  value={ollamaHostsDraft}
                  onChange={(e) => setOllamaHostsDraft(e.target.value)}
                  placeholder={'https://host-a.ngrok-free.dev/v1\nhttps://host-b.ngrok-free.dev/v1'}
                  rows={3}
                  className="font-mono text-xs"
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={upstreamBusy || !ollamaHostsDraft.trim()}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                    onClick={() => saveOllamaHosts(true)}
                  >
                    {upstreamBusy ? 'Saving…' : 'Save prime hosts'}
                  </Button>
                  {(upstream?.ollamaHostsCount ?? 0) > 0 && (
                    <Button size="sm" variant="outline" disabled={upstreamBusy} onClick={() => saveOllamaHosts(false)}>
                      Remove prime hosts
                    </Button>
                  )}
                </div>
                <Button size="sm" variant="ghost" onClick={() => setUpstreamEditing(false)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {(upstream?.pool ?? []).map((c) => (
                  <Badge
                    key={c.id}
                    variant="outline"
                    className={
                      c.healthy
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700 font-mono'
                        : 'border-amber-200 bg-amber-50 text-amber-700 font-mono'
                    }
                  >
                    {c.healthy ? '●' : '◌'} {c.label}
                    {!c.healthy && c.cooldownMs > 0 ? ` · ${Math.ceil(c.cooldownMs / 1000)}s` : ''}
                    {c.recentRateLimits > 0 ? ` · ${c.recentRateLimits}×429` : ''}
                  </Badge>
                ))}
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-zinc-500 hover:text-zinc-800"
                  onClick={() => {
                    setUpstreamKeysDraft('')
                    setUpstreamHostsDraft(upstream?.hosts ?? '')
                    setOllamaHostsDraft(upstream?.ollamaHosts ?? '')
                    setUpstreamEditing(true)
                  }}
                >
                  <Pencil className="h-3.5 w-3.5" />
                  <span className="ml-1.5">
                    Keys / hosts ({(upstream?.keysCount ?? 0) + (upstream?.hostsCount ?? 0) + (upstream?.ollamaHostsCount ?? 0)})
                  </span>
                </Button>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-sky-600" />
            DeepSeek token
          </CardTitle>
          <CardDescription>
            Your own DeepSeek token — serves the deepseek-chat and deepseek-reasoner models through this
            gateway. Works with an official API key (starts with sk-) or a web userToken from
            chat.deepseek.com (the eyJ… value in browser localStorage). Stored server-side, never shown
            in full again.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {deepseekEditing ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="deepseek-token">DeepSeek token</Label>
                <div className="relative">
                  <Input
                    id="deepseek-token"
                    type={showDsKey ? 'text' : 'password'}
                    value={deepseekDraft}
                    onChange={(e) => setDeepseekDraft(e.target.value)}
                    placeholder="sk-… (official) or eyJ… (web userToken)"
                    autoComplete="off"
                    className="pr-10 font-mono"
                    autoFocus
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={showDsKey ? 'Hide token' : 'Show token'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700"
                    onClick={() => setShowDsKey((v) => !v)}
                  >
                    {showDsKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={deepseekBusy || !deepseekDraft.trim()}
                  className="bg-sky-600 hover:bg-sky-700 text-white"
                  onClick={() => saveDeepseekToken(true)}
                >
                  {deepseekBusy ? 'Saving…' : 'Save token'}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setDeepseekEditing(false)}>
                  Cancel
                </Button>
              </div>
              <p className="text-xs text-zinc-500">
                Web userToken: open chat.deepseek.com → DevTools → Application → Local Storage → copy the
                userToken value. It expires when you log out — re-paste then.
              </p>
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <code className="flex-1 rounded-lg border bg-zinc-50 px-3 py-2.5 font-mono text-sm break-all">
                {deepseek?.set
                  ? `${deepseek.masked ?? '••••'}${deepseek.mode ? ` · ${deepseek.mode}` : ''}`
                  : 'not set — deepseek models return a setup error'}
              </code>
              <Button
                size="sm"
                variant="ghost"
                className="text-zinc-500 hover:text-zinc-800"
                onClick={() => {
                  setDeepseekDraft('')
                  setShowDsKey(false)
                  setDeepseekEditing(true)
                }}
              >
                <Pencil className="h-3.5 w-3.5" />
                <span className="ml-1.5">{deepseek?.set ? 'Replace token' : 'Set token'}</span>
              </Button>
              {deepseek?.set && (
                <Button size="sm" variant="outline" disabled={deepseekBusy} onClick={() => saveDeepseekToken(false)}>
                  Remove
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 md:grid-cols-3">
        {steps.map((s) => (
          <Card key={s.title} className="flex flex-col">
            <CardHeader className="pb-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 mb-2">
                <s.icon className="h-4 w-4" />
              </div>
              <CardTitle className="text-sm">{s.title}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-1 flex-col justify-between gap-3">
              <p className="text-xs text-zinc-600 leading-relaxed">{s.body}</p>
              <div>{s.action}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
        <StatCard label="Total requests" value={stats?.totalRequests ?? '–'} icon={<Zap className="h-4 w-4" />} />
        <StatCard label="Requests (24h)" value={stats?.requests24h ?? '–'} icon={<RefreshCw className="h-4 w-4" />} />
        <StatCard
          label="Tokens relayed"
          value={stats ? stats.tokensTotal.toLocaleString() : '–'}
          icon={<Server className="h-4 w-4" />}
        />
        <StatCard label="Active keys" value={stats?.activeKeys ?? '–'} icon={<KeyRound className="h-4 w-4" />} />
      </div>

      <Card className="border-amber-200 bg-amber-50">
        <CardContent className="pt-4 text-xs leading-relaxed text-amber-900">
          <strong className="font-semibold">How permissions work:</strong> the gateway only carries
          the conversation to the model. Everything that touches your PC — files, shell commands,
          edits — is done by Claude Code running locally, under the permission rules you configure
          there. Grant broad permissions only if you trust the session.
        </CardContent>
      </Card>
    </div>
  )
}

function StatCard({ label, value, icon }: { label: string; value: string | number; icon: React.ReactNode }) {
  return (
    <Card>
      <CardContent className="pt-4">
        <div className="flex items-center gap-2 text-zinc-500">
          <span className="text-emerald-600">{icon}</span>
          <span className="text-xs">{label}</span>
        </div>
        <p className="mt-1.5 text-2xl font-semibold tabular-nums">{value}</p>
      </CardContent>
    </Card>
  )
}
