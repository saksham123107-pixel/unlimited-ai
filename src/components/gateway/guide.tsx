'use client'

import { useState } from 'react'
import {
  Code2,
  Info,
  Package,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  Terminal,
} from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { CopyButton } from '@/components/gateway/copy-button'
import { PRIME_MODELS } from '@/lib/relay/models'

function CodeBlock({ code, label }: { code: string; label?: string }) {
  return (
    <div className="group relative rounded-lg border bg-zinc-950 text-zinc-100">
      {label && (
        <div className="px-4 pt-2 text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
      )}
      <pre className="overflow-x-auto p-4 pt-3 text-xs leading-relaxed font-mono">
        <code>{code}</code>
      </pre>
      <div className="absolute right-2 top-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <CopyButton
          value={code}
          label={label || 'Code'}
          className="bg-zinc-800 border-zinc-700 text-zinc-200 hover:bg-zinc-700 hover:text-white h-7 px-2"
        />
      </div>
    </div>
  )
}

type IdeKey = 'claude' | 'vscode' | 'zed' | 'continue' | 'opencode'

const IDES: { key: IdeKey; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: 'claude', label: 'Claude Code', icon: Terminal },
  { key: 'vscode', label: 'VS Code', icon: Code2 },
  { key: 'zed', label: 'Zed', icon: SquareTerminal },
  { key: 'continue', label: 'Continue', icon: Sparkles },
  { key: 'opencode', label: 'OpenCode', icon: Package },
]

export function GuidePanel({ baseUrl }: { baseUrl: string }) {
  const [ide, setIde] = useState<IdeKey>('claude')
  const base = baseUrl || 'https://your-preview-url'
  const placeholderKey = 'sk-gw-paste-your-key-here'

  // ---- snippets shared across IDEs ----
  const macLinux = `export ANTHROPIC_BASE_URL="${base}"
export ANTHROPIC_AUTH_TOKEN="${placeholderKey}"

claude`
  const windows = `$env:ANTHROPIC_BASE_URL = "${base}"
$env:ANTHROPIC_AUTH_TOKEN = "${placeholderKey}"

claude`
  const settingsJson = `{
  "env": {
    "ANTHROPIC_BASE_URL": "${base}",
    "ANTHROPIC_AUTH_TOKEN": "${placeholderKey}"
  }
}`
  const yolo = `# Full auto mode - Claude Code will NOT ask before running
# commands or editing files. Use only in a safe environment.
claude --dangerously-skip-permissions`
  const verify = `claude "List the files in the current folder and explain what this project is."`

  const zedSettings = `{
  "language_models": {
    "anthropic": {
      "api_url": "${base}",
      "available_models": [
        { "name": "glm-5.3", "display_name": "GLM 5.3", "max_tokens": 32000, "tool_call": true },
        { "name": "glm-5.3-flash", "display_name": "GLM 5.3 Flash", "max_tokens": 32000, "tool_call": true }
      ]
    }
  }
}`

  const continueConfig = `models:
  - name: GLM 5.3
    provider: anthropic
    model: glm-5.3
    apiBase: ${base}
    apiKey: ${placeholderKey}
    roles: [chat, edit, apply, summarize]`

  const opencodeConfig = `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "prime": {
      "npm": "@ai-sdk/anthropic",
      "name": "Prime (Anthropic-compatible)",
      "options": {
        "baseURL": "${base}",
        "apiKey": "${placeholderKey}"
      },
      "models": {
        "glm-5.3": { "name": "GLM 5.3 (flagship coding)" },
        "glm-5.2": { "name": "GLM 5.2" },
        "glm-5.3-flash": { "name": "GLM 5.3 Flash" },
        "deepseek-chat": { "name": "DeepSeek Chat" }
      }
    }
  }
}`

  return (
    <div className="space-y-6">
      {/* ---- IDE picker ---- */}
      <div className="flex flex-wrap gap-2">
        {IDES.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => setIde(key)}
            className={`inline-flex items-center gap-2 rounded-full border px-4 py-2 text-sm font-medium transition-colors ${
              ide === key
                ? 'border-emerald-600 bg-emerald-600 text-white shadow-sm'
                : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50'
            }`}
          >
            <Icon className="h-4 w-4" />
            {label}
          </button>
        ))}
      </div>

      {/* ---- Universal values (always visible) ---- */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">The three values every IDE needs</CardTitle>
          <CardDescription>
            The gateway speaks the Anthropic Messages API, so any client that accepts a custom
            Anthropic base URL can use it. Configuration differs per IDE — the values do not.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 md:grid-cols-3">
            <div className="rounded-lg border p-3">
              <p className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Base URL</p>
              <code className="mt-1 block break-all font-mono text-xs">{base}</code>
              <p className="mt-1 text-[11px] text-zinc-500">Page address or tunnel URL — never add /v1</p>
            </div>
            <div className="rounded-lg border p-3">
              <p className="text-xs font-medium text-zinc-500 uppercase tracking-wide">API key</p>
              <code className="mt-1 block font-mono text-xs">sk-gw-…</code>
              <p className="mt-1 text-[11px] text-zinc-500">Create one in the API Keys tab</p>
            </div>
            <div className="rounded-lg border p-3">
              <p className="text-xs font-medium text-zinc-500 uppercase tracking-wide">Model ID</p>
              <code className="mt-1 block font-mono text-xs">glm-5.3</code>
              <p className="mt-1 text-[11px] text-zinc-500">Or glm-5.2 / glm-5.3-flash / deepseek-chat / prime-nolimit — old prime-v1* names still work</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ---- Claude Code ---- */}
      {ide === 'claude' && (
        <>
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Terminal className="h-4 w-4 text-emerald-600" />
                Step 1 — Set two environment variables
              </CardTitle>
              <CardDescription>
                In a <strong>new terminal</strong>, before launching <code className="font-mono text-xs">claude</code>. The same
                variables work for the Claude Code extensions in VS Code and JetBrains.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <p className="mb-2 text-xs font-medium text-zinc-500">macOS / Linux (bash or zsh)</p>
                <CodeBlock label="shell" code={macLinux} />
              </div>
              <div>
                <p className="mb-2 text-xs font-medium text-zinc-500">Windows (PowerShell)</p>
                <CodeBlock label="powershell" code={windows} />
              </div>
              <div>
                <p className="mb-2 text-xs font-medium text-zinc-500">
                  Optional — make it permanent (all future sessions)
                </p>
                <p className="mb-2 text-xs text-zinc-600">
                  Save to <code className="font-mono">~/.claude/settings.json</code> (create the file
                  if it doesn&apos;t exist):
                </p>
                <CodeBlock label="~/.claude/settings.json" code={settingsJson} />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
                Step 2 — Choose your permission level
              </CardTitle>
              <CardDescription>
                Claude Code runs on <strong>your PC</strong>. The gateway never executes anything
                locally — permissions are always decided by Claude Code on your machine.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 md:grid-cols-3">
                <div className="rounded-lg border p-3">
                  <p className="text-sm font-medium">Default (safest)</p>
                  <p className="mt-1 text-xs text-zinc-600 leading-relaxed">
                    Claude Code asks before every file edit, command, and web fetch. You approve or
                    deny each action interactively.
                  </p>
                </div>
                <div className="rounded-lg border p-3">
                  <p className="text-sm font-medium">Custom allow-list</p>
                  <p className="mt-1 text-xs text-zinc-600 leading-relaxed">
                    Inside Claude Code type <code className="font-mono">/permissions</code> to allow
                    specific tools (e.g. always allow <code className="font-mono">Bash(git *)</code>{' '}
                    or <code className="font-mono">Edit</code>) without prompts.
                  </p>
                </div>
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
                  <p className="text-sm font-medium flex items-center gap-1.5">
                    <ShieldAlert className="h-3.5 w-3.5 text-amber-600" /> Full auto
                  </p>
                  <p className="mt-1 text-xs text-amber-800 leading-relaxed">
                    Skip all prompts — the model acts on your PC without asking. Powerful, but only
                    use it in projects you can afford to break.
                  </p>
                </div>
              </div>
              <CodeBlock label="full auto (careful!)" code={yolo} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Step 3 — Verify it works</CardTitle>
              <CardDescription>
                Run this inside Claude Code. If it lists your files, the full loop (Claude Code →
                your gateway → model → tools on your PC) is working.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <CodeBlock label="inside claude" code={verify} />
              <p className="mt-3 text-xs text-zinc-500">
                Also check the <strong>Logs</strong> tab here — every relayed request appears within
                a second, including tokens and duration.
              </p>
            </CardContent>
          </Card>
        </>
      )}

      {/* ---- VS Code (Cline / Roo Code / Kilo Code) ---- */}
      {ide === 'vscode' && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <Code2 className="h-4 w-4 text-emerald-600" />
              VS Code — Cline, Roo Code or Kilo Code
            </CardTitle>
            <CardDescription>
              All three extensions share the same settings shape: pick the Anthropic provider, then
              override the base URL with this gateway.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <ol className="list-decimal space-y-2 pl-5 text-sm text-zinc-700">
              <li>
                Install <strong>Cline</strong>, <strong>Roo Code</strong> or{' '}
                <strong>Kilo Code</strong> from the VS Code Extensions panel.
              </li>
              <li>
                Open the extension panel → top provider dropdown → choose{' '}
                <strong>Anthropic</strong>.
              </li>
              <li>
                Paste your gateway key into <strong>API Key</strong>.
              </li>
              <li>
                Tick <strong>“Use custom base URL”</strong> (Cline / Roo Code) or{' '}
                <strong>“Custom Base URL”</strong> (Kilo Code) and enter:{' '}
                <code className="font-mono text-xs">{base}</code>
              </li>
              <li>
                In the <strong>Model</strong> selector pick <em>custom</em> and type{' '}
                <code className="font-mono text-xs">glm-5.3</code>.
              </li>
            </ol>
            <CodeBlock
              label="values at a glance"
              code={`API Provider : Anthropic
API Key      : ${placeholderKey}
Base URL     : ${base}
Model ID     : glm-5.3   (or glm-5.2 / glm-5.3-flash / deepseek-chat / prime-nolimit)`}
            />
            <p className="text-xs text-zinc-500">
              The extension runs tools (file edits, terminal) inside VS Code under its own approval
              mode — the gateway only relays the conversation.
            </p>
          </CardContent>
        </Card>
      )}

      {/* ---- Zed ---- */}
      {ide === 'zed' && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <SquareTerminal className="h-4 w-4 text-emerald-600" />
              Zed — point the assistant at the gateway
            </CardTitle>
            <CardDescription>
              Zed exposes an <code className="font-mono text-xs">api_url</code> override plus custom
              model definitions for the Anthropic provider.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <ol className="list-decimal space-y-2 pl-5 text-sm text-zinc-700">
              <li>
                Open <code className="font-mono text-xs">settings.json</code> (Zed menu → Settings).
              </li>
              <li>
                Merge the block below, replacing the API key with one from the API Keys tab (or set
                it as the <code className="font-mono text-xs">ANTHROPIC_API_KEY</code> environment
                variable).
              </li>
              <li>
                Restart Zed, open the Assistant panel, and pick <strong>GLM 5.3</strong> in the
                model selector.
              </li>
            </ol>
            <CodeBlock label="settings.json" code={zedSettings} />
          </CardContent>
        </Card>
      )}

      {/* ---- Continue.dev ---- */}
      {ide === 'continue' && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-emerald-600" />
              Continue.dev — VS Code &amp; JetBrains
            </CardTitle>
            <CardDescription>
              Continue&apos;s YAML config supports a custom <code className="font-mono text-xs">apiBase</code> for the
              Anthropic provider.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <ol className="list-decimal space-y-2 pl-5 text-sm text-zinc-700">
              <li>Install the Continue extension, then open its config file.</li>
              <li>Add the model block below under <code className="font-mono text-xs">models:</code>.</li>
              <li>
                Reload the window — <strong>GLM 5.3</strong> appears in the model dropdown.
              </li>
            </ol>
            <CodeBlock label="~/.continue/config.yaml" code={continueConfig} />
          </CardContent>
        </Card>
      )}

      {/* ---- OpenCode ---- */}
      {ide === 'opencode' && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <Package className="h-4 w-4 text-emerald-600" />
              OpenCode — terminal agent
            </CardTitle>
            <CardDescription>
              Define the gateway as a custom provider in <code className="font-mono text-xs">opencode.json</code>.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <ol className="list-decimal space-y-2 pl-5 text-sm text-zinc-700">
              <li>
                Create <code className="font-mono text-xs">opencode.json</code> in your project (or{' '}
                <code className="font-mono text-xs">~/.config/opencode/</code> for global).
              </li>
              <li>Paste the config below and swap in your gateway key.</li>
              <li>
                Start <code className="font-mono text-xs">opencode</code> and select the{' '}
                <strong>GLM 5.3</strong> model with <code className="font-mono text-xs">/models</code>.
              </li>
            </ol>
            <CodeBlock label="opencode.json" code={opencodeConfig} />
          </CardContent>
        </Card>
      )}

      {/* ---- Compatibility notes (always visible) ---- */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Info className="h-4 w-4 text-emerald-600" />
            Compatibility — what connects and what doesn&apos;t
          </CardTitle>
          <CardDescription>
            This gateway speaks the Anthropic Messages API only. Clients that accept a custom
            Anthropic base URL plug in directly; everything else needs that option.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
              <p className="text-sm font-semibold text-emerald-800">Works out of the box</p>
              <ul className="mt-2 space-y-1 text-xs text-emerald-900 leading-relaxed">
                <li>• Claude Code — terminal, VS Code and JetBrains extensions</li>
                <li>• Cline / Roo Code / Kilo Code (custom base URL option)</li>
                <li>• Zed (api_url override)</li>
                <li>• Continue.dev (apiBase)</li>
                <li>• OpenCode, and any SDK that takes an Anthropic base URL</li>
              </ul>
            </div>
            <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3">
              <p className="text-sm font-semibold text-zinc-700">Not directly compatible</p>
              <ul className="mt-2 space-y-1 text-xs text-zinc-600 leading-relaxed">
                <li>• Cursor / Windsurf — their custom endpoint override is OpenAI-format only</li>
                <li>• Codex CLI — speaks the OpenAI protocol</li>
                <li>• Gemini CLI — speaks the Google protocol</li>
              </ul>
              <p className="mt-2 text-[11px] text-zinc-500">
                These tools would need an OpenAI-to-Anthropic translation shim — not included.
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ---- Models ---- */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Models — one gateway, several Prime models</CardTitle>
          <CardDescription>
            Pick the model per request with the standard{' '}
            <code className="font-mono text-xs">&quot;model&quot;</code> field (or the IDE&apos;s model
            picker). Unknown names fall back to{' '}
            <code className="font-mono text-xs">glm-5.3</code>, so every Anthropic client keeps
            working.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <tbody className="divide-y">
                {PRIME_MODELS.map((m) => (
                  <tr key={m.id} className="align-top">
                    <td className="w-1/4 bg-zinc-50 p-3">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <code className="font-mono text-xs font-semibold">{m.id}</code>
                        {m.id === 'glm-5.3' && (
                          <Badge
                            variant="outline"
                            className="border-emerald-200 bg-emerald-50 text-emerald-700 text-[10px]"
                          >
                            recommended
                          </Badge>
                        )}
                        {m.vision && (
                          <Badge
                            variant="outline"
                            className="border-blue-200 bg-blue-50 text-blue-700 text-[10px]"
                          >
                            vision
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="p-3 text-zinc-600">{m.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-zinc-500">
            Note: vision models understand images but don&apos;t run tools — keep coding agents on{' '}
            <code className="font-mono text-xs">glm-5.3</code>. The list is also available
            programmatically at <code className="font-mono text-xs">GET /api/models</code>.
          </p>
        </CardContent>
      </Card>

      {/* ---- Troubleshooting ---- */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Troubleshooting</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <tbody className="divide-y">
                <tr className="align-top">
                  <td className="w-1/3 bg-zinc-50 p-3 font-medium text-red-700">401 authentication_error</td>
                  <td className="p-3 text-zinc-600">
                    The key is wrong, revoked, or missing. Re-copy it from the API Keys tab and
                    restart your IDE / terminal session.
                  </td>
                </tr>
                <tr className="align-top">
                  <td className="w-1/3 bg-zinc-50 p-3 font-medium text-red-700">Connection failed / 404</td>
                  <td className="p-3 text-zinc-600">
                    Base URL is wrong (it must be exactly this page&apos;s address, no{' '}
                    <code className="font-mono">/v1</code> at the end) or the preview server paused —
                    reopen the preview.
                  </td>
                </tr>
                <tr className="align-top">
                  <td className="w-1/3 bg-zinc-50 p-3 font-medium text-red-700">Model name shows glm-5.3</td>
                  <td className="p-3 text-zinc-600">
                    Expected. Requests for any claude-* model are served by glm-5.3
                    behind the scenes.
                  </td>
                </tr>
                <tr className="align-top">
                  <td className="w-1/3 bg-zinc-50 p-3 font-medium text-red-700">429 rate_limit_error</td>
                  <td className="p-3 text-zinc-600">
                    This key hit its requests-per-minute cap (set when the key was created). Wait for
                    the Retry-After seconds shown in the error, or create a key with a higher limit.
                  </td>
                </tr>
                <tr className="align-top">
                  <td className="w-1/3 bg-zinc-50 p-3 font-medium text-red-700">Slow first reply</td>
                  <td className="p-3 text-zinc-600">
                    The model backend warms up on the first call; later requests are faster.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
