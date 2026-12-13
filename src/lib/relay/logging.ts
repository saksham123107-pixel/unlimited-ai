import { db } from '@/lib/db'

export interface LogEntry {
  keyId?: string | null
  keyName?: string | null
  endpoint: string
  model?: string | null
  stream?: boolean
  inputTokens?: number
  outputTokens?: number
  durationMs?: number
  status?: string
  error?: string | null
}

/** Fire-and-forget request logging; never throws into the request path. */
export async function logRequest(entry: LogEntry): Promise<void> {
  try {
    await db.requestLog.create({
      data: {
        keyId: entry.keyId ?? null,
        keyName: entry.keyName ?? null,
        endpoint: entry.endpoint,
        model: entry.model ?? null,
        stream: entry.stream ?? false,
        inputTokens: entry.inputTokens ?? 0,
        outputTokens: entry.outputTokens ?? 0,
        durationMs: entry.durationMs ?? 0,
        status: entry.status ?? 'ok',
        error: entry.error ?? null,
      },
    })
    if (entry.keyId) {
      db.apiKey
        .update({ where: { id: entry.keyId }, data: { lastUsedAt: new Date() } })
        .catch(() => {})
    }
  } catch (e) {
    console.error('Failed to write request log:', e)
  }
}
