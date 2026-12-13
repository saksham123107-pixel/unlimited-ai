'use client'

import { useCallback, useEffect, useState } from 'react'
import { Crown, Eye, EyeOff, Infinity as InfinityIcon, KeyRound, Plus, Trash2, Zap } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { CopyButton } from '@/components/gateway/copy-button'
import { useToast } from '@/hooks/use-toast'
import { PLAN_LIST, planOf, rpmLabel, type PlanId } from '@/lib/relay/plans'

interface ApiKeyRow {
  id: string
  name: string
  key: string
  prefix: string
  plan: PlanId
  rateLimitRpm: number
  revoked: boolean
  createdAt: string
  lastUsedAt: string | null
  requestCount: number
}

const PLAN_BADGE: Record<PlanId, string> = {
  free: 'border-zinc-200 bg-zinc-100 text-zinc-600',
  pro: 'border-blue-200 bg-blue-50 text-blue-700',
  premium: 'border-amber-200 bg-amber-50 text-amber-700',
  unlimited: 'border-emerald-200 bg-emerald-50 text-emerald-700',
}

function planIcon(plan: PlanId) {
  if (plan === 'premium') return <Crown className="h-3 w-3" />
  if (plan === 'unlimited') return <InfinityIcon className="h-3 w-3" />
  if (plan === 'pro') return <Zap className="h-3 w-3" />
  return null
}

export function KeysPanel({ effectiveBase }: { effectiveBase: string }) {
  const [keys, setKeys] = useState<ApiKeyRow[] | null>(null)
  const [name, setName] = useState('')
  const [plan, setPlan] = useState<PlanId>('free')
  const [creating, setCreating] = useState(false)
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [toRevoke, setToRevoke] = useState<ApiKeyRow | null>(null)
  const { toast } = useToast()

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/keys')
      if (res.status === 401) return // session expired; gate handles re-login
      if (res.ok) {
        const data = await res.json()
        setKeys(data.keys)
      }
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => {
      load()
    }, 0)
    return () => clearTimeout(t)
  }, [load])

  async function createKey() {
    setCreating(true)
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() || 'My key', plan }),
      })
      const data = await res.json()
      if (res.ok) {
        setName('')
        setKeys((prev) => [data, ...(prev ?? [])])
        toast({ title: 'API key created', description: 'Copy it into your IDE or Claude Code.' })
      } else {
        toast({ title: 'Could not create key', description: data.error, variant: 'destructive' })
      }
    } finally {
      setCreating(false)
    }
  }

  async function changePlan(key: ApiKeyRow, nextPlan: PlanId) {
    if (nextPlan === key.plan) return
    const res = await fetch(`/api/keys/${key.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: nextPlan }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) {
      setKeys(
        (prev) =>
          prev?.map((k) =>
            k.id === key.id ? { ...k, plan: data.plan, rateLimitRpm: data.rateLimitRpm } : k
          ) ?? null
      )
      const def = planOf(data.plan)
      toast({
        title: `${key.name} is now ${def.label}`,
        description: `Rate limit: ${rpmLabel(data.rateLimitRpm)}.`,
      })
    } else {
      toast({ title: 'Plan change failed', description: data.error, variant: 'destructive' })
    }
  }

  async function revokeKey(key: ApiKeyRow) {
    const res = await fetch(`/api/keys/${key.id}`, { method: 'DELETE' })
    if (res.ok) {
      setKeys((prev) => prev?.map((k) => (k.id === key.id ? { ...k, revoked: true } : k)) ?? null)
      toast({ title: 'Key revoked', description: `${key.name} can no longer be used.` })
    } else {
      toast({ title: 'Could not revoke key', variant: 'destructive' })
    }
    setToRevoke(null)
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Create a new API key</CardTitle>
          <CardDescription>
            Each key is used against <code className="font-mono text-xs">{effectiveBase || 'your-base-url'}/v1/messages</code>.
            Its plan sets the rate limit — upgrade any key later.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col sm:flex-row gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (!creating) createKey()
            }}
          >
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Key name (e.g. my-laptop)"
              maxLength={60}
              className="flex-1"
              aria-label="Key name"
            />
            <Select value={plan} onValueChange={(v) => setPlan(v as PlanId)}>
              <SelectTrigger className="w-full sm:w-52" aria-label="Plan">
                <div className="flex items-center gap-1.5">
                  {planIcon(plan)}
                  <SelectValue placeholder="Plan" />
                </div>
              </SelectTrigger>
              <SelectContent>
                {PLAN_LIST.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.label} — {rpmLabel(p.rpm)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="submit" disabled={creating} className="bg-emerald-600 hover:bg-emerald-700 text-white">
              <Plus className="h-4 w-4 mr-1.5" />
              {creating ? 'Creating…' : 'Create key'}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Crown className="h-4 w-4 text-amber-500" />
            Plans
          </CardTitle>
          <CardDescription>
            A plan is a rate-limit tier. Upgrade a key any time — it keeps the same secret.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {PLAN_LIST.map((p) => (
              <div
                key={p.id}
                className={`rounded-lg border p-3 ${
                  p.id === 'premium' ? 'border-amber-200 bg-amber-50/60' : ''
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <span className={p.id === 'free' ? 'text-zinc-500' : p.id === 'pro' ? 'text-blue-600' : p.id === 'premium' ? 'text-amber-600' : 'text-emerald-600'}>
                    {planIcon(p.id)}
                  </span>
                  <p className="text-sm font-semibold">{p.label}</p>
                </div>
                <p className="mt-1 font-mono text-sm">{rpmLabel(p.rpm)}</p>
                <p className="mt-1 text-[11px] text-zinc-500 leading-snug">{p.description}</p>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Your keys</CardTitle>
          <CardDescription>
            Keys are stored so you can reveal them again — this is a personal gateway. Revoke any
            key that leaks.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {keys === null ? (
            <p className="text-sm text-zinc-500 py-6 text-center">Loading keys…</p>
          ) : keys.length === 0 ? (
            <div className="py-10 text-center">
              <KeyRound className="h-8 w-8 mx-auto text-zinc-300" />
              <p className="mt-2 text-sm text-zinc-500">No keys yet — create your first one above.</p>
            </div>
          ) : (
            <div className="max-h-96 overflow-y-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Key</TableHead>
                    <TableHead className="hidden md:table-cell">Created</TableHead>
                    <TableHead className="hidden md:table-cell">Last used</TableHead>
                    <TableHead className="hidden sm:table-cell text-right">Requests</TableHead>
                    <TableHead>Plan (rate limit)</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {keys.map((k) => (
                    <TableRow key={k.id}>
                      <TableCell className="font-medium">{k.name}</TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1.5">
                          <code className="font-mono text-xs">
                            {revealed[k.id] ? k.key : `${k.key.slice(0, 10)}...${k.key.slice(-4)}`}
                          </code>
                          <button
                            type="button"
                            aria-label={revealed[k.id] ? 'Hide key' : 'Reveal key'}
                            className="p-1 text-zinc-400 hover:text-zinc-700"
                            onClick={() => setRevealed((p) => ({ ...p, [k.id]: !p[k.id] }))}
                          >
                            {revealed[k.id] ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                          <CopyButton value={k.key} label="Key" className="h-7 px-2" />
                        </div>
                      </TableCell>
                      <TableCell className="hidden md:table-cell text-xs text-zinc-500">
                        {new Date(k.createdAt).toLocaleDateString()}
                      </TableCell>
                      <TableCell className="hidden md:table-cell text-xs text-zinc-500">
                        {k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : 'never'}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell text-right tabular-nums text-xs">
                        {k.requestCount}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <Badge variant="outline" className={`gap-1 ${PLAN_BADGE[k.plan]}`}>
                            {planIcon(k.plan)}
                            {planOf(k.plan).label}
                          </Badge>
                          {!k.revoked ? (
                            <Select
                              value={k.plan}
                              onValueChange={(v) => changePlan(k, v as PlanId)}
                            >
                              <SelectTrigger
                                className="h-7 w-[104px] text-xs"
                                aria-label={`Change plan for ${k.name}`}
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {PLAN_LIST.map((p) => (
                                  <SelectItem key={p.id} value={p.id} className="text-xs">
                                    {p.label} · {rpmLabel(p.rpm)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            <span className="text-xs text-zinc-400">{rpmLabel(k.rateLimitRpm)}</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        {k.revoked ? (
                          <Badge variant="secondary" className="bg-zinc-100 text-zinc-500">
                            Revoked
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-emerald-700">
                            Active
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {!k.revoked && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-red-600 hover:text-red-700 hover:bg-red-50"
                            onClick={() => setToRevoke(k)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span className="sr-only sm:not-sr-only sm:ml-1.5">Revoke</span>
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <AlertDialog open={!!toRevoke} onOpenChange={(open) => !open && setToRevoke(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke &ldquo;{toRevoke?.name}&rdquo;?</AlertDialogTitle>
            <AlertDialogDescription>
              Any client using this key — Claude Code, Cline, Zed, anything — will immediately
              start failing with 401 errors. You can create a new key at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700 text-white"
              onClick={() => toRevoke && revokeKey(toRevoke)}
            >
              Revoke key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
