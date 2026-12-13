'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  BookOpen,
  KeyRound,
  LogOut,
  MessageSquare,
  ScrollText,
  Terminal,
  Waves,
} from 'lucide-react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { OverviewPanel } from '@/components/gateway/overview'
import { KeysPanel } from '@/components/gateway/keys-panel'
import { PlaygroundPanel } from '@/components/gateway/playground'
import { GuidePanel } from '@/components/gateway/guide'
import { LogsPanel } from '@/components/gateway/logs-panel'
import { LoginScreen } from '@/components/gateway/login-screen'
import { PublicLanding } from '@/components/gateway/public-landing'

export type TabKey = 'overview' | 'keys' | 'playground' | 'guide' | 'logs'

export default function GatewayApp() {
  const [tab, setTab] = useState<TabKey>('overview')
  const [origin, setOrigin] = useState('')
  const [customBase, setCustomBase] = useState<string | null>(null)
  const [authState, setAuthState] = useState<'checking' | 'locked' | 'open'>('checking')
  const [showLogin, setShowLogin] = useState(false)

  const checkSession = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/session', { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        setAuthState(data.authenticated ? 'open' : 'locked')
      } else {
        setAuthState('locked')
      }
    } catch {
      setAuthState('locked')
    }
  }, [])

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/settings')
      if (res.ok) {
        const data = await res.json()
        setCustomBase(data.baseUrl ?? null)
      }
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => {
      checkSession()
      setOrigin(window.location.origin)
    }, 0)
    return () => clearTimeout(t)
  }, [checkSession])

  useEffect(() => {
    if (authState !== 'open') return
    const t = setTimeout(() => {
      loadSettings()
    }, 0)
    return () => clearTimeout(t)
  }, [authState, loadSettings])

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST' })
    } catch {
      // ignore
    }
    setAuthState('locked')
    setShowLogin(false) // back to the public guide, not the login form
  }

  // The URL clients should use: custom tunnel URL when set, else this page's origin.
  const effectiveBase = customBase || (origin || 'https://your-preview-url')

  if (authState === 'checking') {
    return <div className="min-h-screen bg-zinc-50" />
  }
  if (authState === 'locked') {
    if (showLogin) {
      return (
        <LoginScreen
          onAuthed={() => {
            setAuthState('open')
            setShowLogin(false)
          }}
          onBack={() => setShowLogin(false)}
        />
      )
    }
    return <PublicLanding onEnterLogin={() => setShowLogin(true)} />
  }

  return (
    <div className="min-h-screen flex flex-col bg-zinc-50 text-zinc-900">
      <header className="border-b bg-white">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm">
              <Terminal className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold leading-tight">Prime Gateway</h1>
              <p className="text-xs text-zinc-500 truncate">
                Personal AI gateway — Claude Code & your favorite IDEs
              </p>
            </div>
          </div>
          <div className="hidden sm:flex items-center gap-2">
            <Badge variant="outline" className="gap-1.5 border-emerald-200 bg-emerald-50 text-emerald-700">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              Gateway online
            </Badge>
            <Badge variant="outline" className="border-zinc-200 text-zinc-600 font-mono">
              glm-5.3
            </Badge>
            <Button
              size="sm"
              variant="ghost"
              className="text-zinc-500 hover:text-zinc-800"
              onClick={logout}
            >
              <LogOut className="h-3.5 w-3.5" />
              <span className="ml-1.5">Sign out</span>
            </Button>
          </div>
        </div>
      </header>

      <main className="flex-1 mx-auto w-full max-w-6xl px-4 sm:px-6 py-6">
        <Tabs value={tab} onValueChange={(v) => setTab(v as TabKey)} className="w-full">
          <TabsList className="mb-6 flex flex-wrap h-auto gap-1 justify-start">
            <TabsTrigger value="overview" className="gap-1.5">
              <Waves className="h-3.5 w-3.5" /> Overview
            </TabsTrigger>
            <TabsTrigger value="keys" className="gap-1.5">
              <KeyRound className="h-3.5 w-3.5" /> API Keys
            </TabsTrigger>
            <TabsTrigger value="playground" className="gap-1.5">
              <MessageSquare className="h-3.5 w-3.5" /> Playground
            </TabsTrigger>
            <TabsTrigger value="guide" className="gap-1.5">
              <BookOpen className="h-3.5 w-3.5" /> Setup Guide
            </TabsTrigger>
            <TabsTrigger value="logs" className="gap-1.5">
              <ScrollText className="h-3.5 w-3.5" /> Logs
            </TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="mt-0">
            <OverviewPanel
              effectiveBase={effectiveBase}
              customBase={customBase}
              onCustomBaseChange={(url) => setCustomBase(url)}
              onNavigate={(t) => setTab(t)}
            />
          </TabsContent>
          <TabsContent value="keys" className="mt-0">
            <KeysPanel effectiveBase={effectiveBase} />
          </TabsContent>
          <TabsContent value="playground" className="mt-0">
            <PlaygroundPanel />
          </TabsContent>
          <TabsContent value="guide" className="mt-0">
            <GuidePanel baseUrl={effectiveBase} />
          </TabsContent>
          <TabsContent value="logs" className="mt-0">
            <LogsPanel />
          </TabsContent>
        </Tabs>
      </main>

      <footer className="mt-auto border-t bg-white">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-4 text-xs text-zinc-500 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
          <p>
            Prime Gateway relays Anthropic-style requests to the Prime AI models. Coding agents run
            on your PC — permissions are granted there, never here.
          </p>
          <p className="font-mono">{effectiveBase}/v1/messages</p>
        </div>
      </footer>
    </div>
  )
}
