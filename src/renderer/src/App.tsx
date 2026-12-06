import { useCallback, useEffect, useState } from 'react'
import type { ConnectOptions, SessionId, SessionStatus } from '@shared/ipc'
import { ConnectDialog } from './components/ConnectDialog'
import { PromptHost } from './components/PromptHost'
import { TerminalView } from './components/TerminalView'

interface Tab {
  key: string
  title: string
  sessionId: SessionId
  status: SessionStatus
}

export function App(): React.JSX.Element {
  const [tabs, setTabs] = useState<Tab[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [showConnect, setShowConnect] = useState(true)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<{ dataDir: string; portable: boolean } | null>(null)

  useEffect(() => {
    void window.workbench.invoke('app:info').then(setInfo)
    return window.workbench.on('ssh:status', ({ sessionId, status }) =>
      setTabs((ts) => ts.map((t) => (t.sessionId === sessionId ? { ...t, status } : t)))
    )
  }, [])

  const connect = async (opts: ConnectOptions): Promise<void> => {
    setConnecting(true)
    setError(null)
    try {
      const { sessionId } = await window.workbench.invoke('ssh:connect', opts)
      const key = crypto.randomUUID()
      setTabs((ts) => [...ts, { key, sessionId, title: `${opts.username}@${opts.host}`, status: { state: 'ready' } }])
      setActive(key)
      setShowConnect(false)
    } catch (e) {
      setError(cleanIpcError(e))
    } finally {
      setConnecting(false)
    }
  }

  const closeTab = useCallback((key: string) => {
    setTabs((ts) => {
      const tab = ts.find((t) => t.key === key)
      if (tab) void window.workbench.invoke('ssh:disconnect', tab.sessionId)
      const rest = ts.filter((t) => t.key !== key)
      setActive((a) => (a === key ? (rest.at(-1)?.key ?? null) : a))
      return rest
    })
  }, [])

  // Global shortcuts. Inside the terminal, plain Ctrl+T / Ctrl+W belong to the shell,
  // so the terminal only lets Ctrl+Shift+T / Ctrl+Shift+W through (see TerminalView).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.altKey) return
      const k = e.key.toLowerCase()
      const inTerminal = (e.target as HTMLElement | null)?.closest?.('.xterm') != null
      if (inTerminal && !e.shiftKey && (k === 't' || k === 'w')) return
      if (k === 't') {
        e.preventDefault()
        setShowConnect(true)
      } else if (k === 'w' && active) {
        e.preventDefault()
        closeTab(active)
      } else if (e.key === 'Tab' && tabs.length > 1) {
        e.preventDefault()
        const i = tabs.findIndex((t) => t.key === active)
        const next = (i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length
        setActive(tabs[next].key)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, tabs, closeTab])

  return (
    <div className="app">
      <div className="tabbar">
        {tabs.map((t) => (
          <div
            key={t.key}
            className={`tab ${t.key === active ? 'active' : ''} ${t.status.state}`}
            onClick={() => setActive(t.key)}
            onAuxClick={(e) => e.button === 1 && closeTab(t.key)}
            title={t.status.state === 'closed' ? 'Disconnesso' : t.title}
          >
            <span className="dot" />
            <span className="tab-title">{t.title}</span>
            <button
              className="tab-close"
              onClick={(e) => {
                e.stopPropagation()
                closeTab(t.key)
              }}
              aria-label="Chiudi tab"
            >
              ×
            </button>
          </div>
        ))}
        <button className="tab-new" onClick={() => setShowConnect(true)} title="Nuova connessione (Ctrl+T)">
          +
        </button>
        <div className="spacer" />
        {info && (
          <span className="data-dir" title={info.dataDir}>
            {info.portable ? 'portable' : 'dati in %APPDATA%'}
          </span>
        )}
      </div>

      <div className="workspace">
        {tabs.map((t) => (
          <div key={t.key} className="tab-pane" hidden={t.key !== active}>
            <TerminalView sessionId={t.sessionId} active={t.key === active} closed={t.status.state === 'closed'} />
          </div>
        ))}
        {tabs.length === 0 && !showConnect && (
          <div className="empty">
            <button onClick={() => setShowConnect(true)}>Nuova connessione (Ctrl+T)</button>
          </div>
        )}
      </div>

      {showConnect && (
        <ConnectDialog
          busy={connecting}
          error={error}
          onConnect={connect}
          onCancel={tabs.length ? () => setShowConnect(false) : undefined}
        />
      )}
      <PromptHost />
    </div>
  )
}

function cleanIpcError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  return msg.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')
}
