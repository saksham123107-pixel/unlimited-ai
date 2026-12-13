'use client'

import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'

interface LogRow {
  id: string
  keyName: string | null
  endpoint: string
  model: string | null
  stream: boolean
  inputTokens: number
  outputTokens: number
  durationMs: number
  status: string
  error: string | null
  createdAt: string
}

export function LogsPanel() {
  const [logs, setLogs] = useState<LogRow[] | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/logs')
      if (res.ok) {
        const data = await res.json()
        setLogs(data.logs)
      }
    } catch {
      // ignore
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => {
      load()
    }, 0)
    return () => clearTimeout(t)
  }, [load])

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">Relayed requests</CardTitle>
            <CardDescription>Last 100 requests through the gateway.</CardDescription>
          </div>
          <Button size="sm" variant="outline" onClick={load} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span className="ml-1.5">Refresh</span>
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {logs === null ? (
          <p className="text-sm text-zinc-500 py-6 text-center">Loading logs…</p>
        ) : logs.length === 0 ? (
          <p className="text-sm text-zinc-500 py-10 text-center">
            No requests yet. Once Claude Code talks through the gateway, entries appear here.
          </p>
        ) : (
          <div className="max-h-[480px] overflow-y-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Key</TableHead>
                  <TableHead className="hidden sm:table-cell">Model</TableHead>
                  <TableHead className="text-right">In / Out tokens</TableHead>
                  <TableHead className="text-right hidden md:table-cell">Duration</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {logs.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell className="text-xs whitespace-nowrap">
                      {new Date(l.createdAt).toLocaleTimeString()}
                      <span className="block text-[10px] text-zinc-400">
                        {new Date(l.createdAt).toLocaleDateString()}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs">{l.keyName ?? '–'}</TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <code className="font-mono text-xs text-zinc-500">{l.model ?? '–'}</code>
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {l.inputTokens.toLocaleString()} / {l.outputTokens.toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums hidden md:table-cell">
                      {(l.durationMs / 1000).toFixed(1)}s
                    </TableCell>
                    <TableCell>
                      {l.status === 'ok' ? (
                        <Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-emerald-700">
                          ok
                        </Badge>
                      ) : l.status === 'rate_limited' ? (
                        <Badge
                          variant="outline"
                          className="border-amber-200 bg-amber-50 text-amber-700"
                          title={l.error ?? 'rate_limited'}
                        >
                          rate_limited
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="border-red-200 bg-red-50 text-red-700"
                          title={l.error ?? 'error'}
                        >
                          {l.status}
                        </Badge>
                      )}
                      {l.stream && (
                        <span className="ml-1.5 text-[10px] text-zinc-400 align-middle">stream</span>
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
  )
}
