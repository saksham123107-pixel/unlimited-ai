'use client'

import { useEffect, useRef, useState } from 'react'
import { Send, Trash2 } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/hooks/use-toast'
import type { ModelDef } from '@/lib/relay/models'

interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export function PlaygroundPanel() {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [models, setModels] = useState<ModelDef[]>([])
  const [model, setModel] = useState('glm-5.3')
  const scrollRef = useRef<HTMLDivElement>(null)
  const { toast } = useToast()

  useEffect(() => {
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/models')
        if (res.ok) {
          const data = await res.json()
          setModels(data.models ?? [])
        }
      } catch {
        // ignore
      }
    }, 0)
    return () => clearTimeout(t)
  }, [])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight })
  }, [messages, sending])

  async function send() {
    const text = input.trim()
    if (!text || sending) return
    const next: ChatMessage[] = [...messages, { role: 'user', content: text }]
    setMessages(next)
    setInput('')
    setSending(true)
    try {
      const res = await fetch('/api/playground', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: next, model }),
      })
      const data = await res.json()
      if (res.ok) {
        setMessages([...next, { role: 'assistant', content: data.content || '' }])
      } else {
        toast({ title: 'Request failed', description: data.error, variant: 'destructive' })
        setMessages(next)
      }
    } catch (e) {
      toast({
        title: 'Request failed',
        description: e instanceof Error ? e.message : 'Network error',
        variant: 'destructive',
      })
      setMessages(next)
    } finally {
      setSending(false)
    }
  }

  return (
    <Card className="flex flex-col">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">Playground</CardTitle>
            <CardDescription>
              Chat with the same models your Claude Code sessions use. No API key needed here.
            </CardDescription>
          </div>
          {messages.length > 0 && (
            <div className="flex items-center gap-2 shrink-0">
              <Select value={model} onValueChange={setModel}>
                <SelectTrigger className="h-8 w-[190px] text-xs" aria-label="Model">
                  <SelectValue placeholder="Model" />
                </SelectTrigger>
                <SelectContent>
                  {(models.length ? models : [{ id: 'glm-5.3', label: 'GLM 5.3' }]).map((m) => (
                    <SelectItem key={m.id} value={m.id} className="text-xs">
                      {m.label} · {m.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setMessages([])}
                className="text-zinc-500 hover:text-zinc-800"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span className="ml-1.5">Clear</span>
              </Button>
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex-1 flex flex-col gap-4">
        <div
          ref={scrollRef}
          className="min-h-[320px] max-h-[480px] overflow-y-auto rounded-lg border bg-zinc-50 p-4 space-y-3"
        >
          {messages.length === 0 ? (
            <div className="h-full min-h-[280px] flex items-center justify-center text-center">
              <p className="text-sm text-zinc-400">
                Ask something to test the model behind your gateway.
                <br />
                Example: &ldquo;Explain what an Anthropic-compatible relay does in 3 sentences.&rdquo;
              </p>
            </div>
          ) : (
            messages.map((m, i) => (
              <div
                key={i}
                className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm whitespace-pre-wrap leading-relaxed ${
                    m.role === 'user'
                      ? 'bg-emerald-600 text-white rounded-br-md'
                      : 'bg-white border text-zinc-800 rounded-bl-md'
                  }`}
                >
                  {m.content || (sending && i === messages.length - 1 ? '…' : '')}
                </div>
              </div>
            ))
          )}
          {sending && messages[messages.length - 1]?.role === 'user' && (
            <div className="flex justify-start">
              <div className="bg-white border rounded-2xl rounded-bl-md px-4 py-2.5 text-sm text-zinc-400">
                <span className="inline-flex gap-1">
                  <span className="h-1.5 w-1.5 rounded-full bg-zinc-400 animate-bounce" />
                  <span className="h-1.5 w-1.5 rounded-full bg-zinc-400 animate-bounce [animation-delay:120ms]" />
                  <span className="h-1.5 w-1.5 rounded-full bg-zinc-400 animate-bounce [animation-delay:240ms]" />
                </span>
              </div>
            </div>
          )}
        </div>

        <form
          className="flex flex-col sm:flex-row gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            send()
          }}
        >
          <Textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                send()
              }
            }}
            placeholder="Type a message… (Enter to send, Shift+Enter for newline)"
            rows={2}
            className="flex-1 resize-none"
            aria-label="Message"
          />
          <Button
            type="submit"
            disabled={sending || !input.trim()}
            className="bg-emerald-600 hover:bg-emerald-700 text-white sm:self-end"
          >
            <Send className="h-4 w-4 mr-1.5" />
            Send
          </Button>
        </form>
      </CardContent>
    </Card>
  )
}
