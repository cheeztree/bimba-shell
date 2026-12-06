import { useCallback, useEffect, useState } from 'react'
import type { ConnectOptions, SessionId, SessionStatus, ViewMode } from '@shared/ipc'
import { ConnectDialog } from './components/ConnectDialog'
import { PromptHost } from './components/PromptHost'
import { QueuePanel } from './components/QueuePanel'
import { SessionView } from './components/SessionView'
import { loadSettings } from './state/settings'

interface Tab {
  key: string
  title: string
  sessionId: SessionId
  hostId: string
  status: SessionStatus
  viewMode: ViewMode
}

export function App(): React.JSX.Element {
  const [tabs, setTabs] = useState<Tab[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [showConnect, setShowConnect] = useState(true)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<{ dataDir: string; portable: boolean } | null>(null)

  useEffect(() => {
    void loadSettings()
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
      const hostId = await window.workbench.invoke('ssh:hostId', sessionId)
      const key = crypto.randomUUID()
      setTabs((ts) => [
        ...ts,
        { key, sessionId, hostId, title: `${opts.username}@${opts.host}`, status: { state: 'ready' }, viewMode: 'terminal' }
      ])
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

  const setViewMode = (key: string, viewMode: ViewMode): void =>
    setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, viewMode } : t)))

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
      } else if (e.shiftKey && k === 'e' && active) {
        // Ctrl+Shift+E: toggle terminal / file manager
        e.preventDefault()
        const t = tabs.find((x) => x.key === active)
        if (t) setViewMode(t.key, t.viewMode === 'terminal' ? 'files' : 'terminal')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, tabs, closeTab])

  const activeTab = tabs.find((t) => t.key === active)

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
        {activeTab && (
          <div className="segmented tabbar-seg" role="group" aria-label="Vista (Ctrl+Shift+E)">
            <button className={activeTab.viewMode === 'terminal' ? 'on' : ''} onClick={() => setViewMode(activeTab.key, 'terminal')}>
              Terminale
            </button>
            <button className={activeTab.viewMode === 'files' ? 'on' : ''} onClick={() => setViewMode(activeTab.key, 'files')}>
              File manager
            </button>
          </div>
        )}
        {info && (
          <span className="data-dir" title={info.dataDir}>
            {info.portable ? 'portable' : 'dati in %APPDATA%'}
          </span>
        )}
      </div>

      <div className="workspace">
        {tabs.map((t) => (
          <div key={t.key} className="tab-pane" data-session={t.sessionId} hidden={t.key !== active}>
            <SessionView
              sessionId={t.sessionId}
              hostId={t.hostId}
              active={t.key === active}
              closed={t.status.state === 'closed'}
              viewMode={t.viewMode}
            />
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
      <QueuePanel />
      <PromptHost />
    </div>
  )
}

function cleanIpcError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  return msg.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')
}
