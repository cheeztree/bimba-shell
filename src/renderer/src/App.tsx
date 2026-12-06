import { useCallback, useEffect, useState } from 'react'
import type { ConnectOptions, SessionId, SessionStatus, ViewMode } from '@shared/ipc'
import { ConnectDialog } from './components/ConnectDialog'
import { PromptHost } from './components/PromptHost'
import { QueuePanel } from './components/QueuePanel'
import { EditsBar } from './components/EditsBar'
import { MacroPanel } from './components/macros/MacroPanel'
import { RecordBar } from './components/macros/RecordBar'
import { setActiveSession } from './state/macros'
import { TunnelPanel } from './components/tunnels/TunnelPanel'
import { isActive, loadTunnels, useTunnels } from './state/tunnels'
import { SessionView } from './components/SessionView'
import { Splitter } from './components/Splitter'
import { Sidebar } from './components/sessions/Sidebar'
import { askUnlock, unlockAtStartup, VaultHost } from './components/sessions/VaultDialogs'
import { cleanIpcError, getLibrary, loadLibrary } from './state/library'
import { loadSettings, updateLayout, useSettings } from './state/settings'

interface Tab {
  key: string
  title: string
  /** Missing while connecting (or if the connection failed). */
  sessionId?: SessionId
  hostId?: string
  status: SessionStatus
  viewMode: ViewMode
  /** Saved session this tab was opened from (for "Riprova"). */
  savedId?: string
}

export function App(): React.JSX.Element {
  const [tabs, setTabs] = useState<Tab[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [showConnect, setShowConnect] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<{ dataDir: string; portable: boolean } | null>(null)
  const { layout } = useSettings()
  const { states: tunnelStates } = useTunnels()
  const runningTunnels = Object.values(tunnelStates).filter(isActive).length

  useEffect(() => {
    void loadSettings()
    loadTunnels()
    // tunnels marked "start when the app opens" go after the master password prompt, so they can use the vault
    void loadLibrary()
      .then(unlockAtStartup)
      .finally(() => void window.workbench.invoke('tunnel:autostart'))
    void window.workbench.invoke('app:info').then(setInfo)
    return window.workbench.on('ssh:status', ({ sessionId, status }) =>
      setTabs((ts) => ts.map((t) => (t.sessionId === sessionId ? { ...t, status } : t)))
    )
  }, [])

  const patchTab = (key: string, patch: Partial<Tab>): void => setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, ...patch } : t)))

  /** Quick connect (Ctrl+T dialog): errors stay in the dialog. */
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

  /** Saved session: the tab opens at once and shows progress / errors itself. */
  const connectSaved = async (savedId: string, reuseKey?: string): Promise<void> => {
    const s = getLibrary().saved.sessions.find((x) => x.id === savedId)
    if (!s) return
    const key = reuseKey ?? crypto.randomUUID()
    const base: Tab = { key, title: s.name, status: { state: 'connecting' }, viewMode: 'terminal', savedId }
    setTabs((ts) => (reuseKey ? ts.map((t) => (t.key === key ? base : t)) : [...ts, base]))
    setActive(key)
    if (s.hasSecret && getLibrary().vault.state === 'locked') {
      await askUnlock(`"${s.name}" ha una password salvata: sblocca per usarla, oppure continua e la inserirai a mano.`)
    }
    try {
      const { sessionId, title } = await window.workbench.invoke('saved:connect', savedId)
      const hostId = await window.workbench.invoke('ssh:hostId', sessionId)
      patchTab(key, { sessionId, hostId, title, status: { state: 'ready' } })
    } catch (e) {
      patchTab(key, { status: { state: 'error', message: cleanIpcError(e) } })
    }
  }

  const closeTab = useCallback((key: string) => {
    setTabs((ts) => {
      const tab = ts.find((t) => t.key === key)
      if (tab?.sessionId) void window.workbench.invoke('ssh:disconnect', tab.sessionId)
      const rest = ts.filter((t) => t.key !== key)
      setActive((a) => (a === key ? (rest.at(-1)?.key ?? null) : a))
      return rest
    })
  }, [])

  const setViewMode = (key: string, viewMode: ViewMode): void => patchTab(key, { viewMode })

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
      } else if (e.shiftKey && k === 'b') {
        // Ctrl+Shift+B: show / hide the sessions sidebar
        e.preventDefault()
        updateLayout({ sidebarVisible: !layout.sidebarVisible })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, tabs, closeTab, layout.sidebarVisible])

  const activeTab = tabs.find((t) => t.key === active)
  useEffect(() => setActiveSession(activeTab?.status.state === 'ready' ? (activeTab.sessionId ?? null) : null), [activeTab])

  const sideTab = layout.sidebarTab === 'macros' || layout.sidebarTab === 'tunnels' ? layout.sidebarTab : 'sessions'
  const sideTabs = (
    <div className="segmented sb-tabs" role="tablist" aria-label="Barra laterale">
      {(
        [
          ['sessions', 'Sessioni'],
          ['macros', 'Macro'],
          ['tunnels', 'Tunnel']
        ] as const
      ).map(([id, label]) => (
        <button key={id} role="tab" aria-selected={sideTab === id} className={sideTab === id ? 'on' : ''} onClick={() => updateLayout({ sidebarTab: id })}>
          {label}
          {id === 'tunnels' && runningTunnels > 0 && (
            <span className="sb-badge" title={`${runningTunnels} tunnel attivi`}>
              {runningTunnels}
            </span>
          )}
        </button>
      ))}
    </div>
  )

  return (
    <div className="app">
      <div className="tabbar">
        <button
          className={`sidebar-toggle ${layout.sidebarVisible ? 'on' : ''}`}
          onClick={() => updateLayout({ sidebarVisible: !layout.sidebarVisible })}
          title="Sessioni salvate (Ctrl+Shift+B)"
          aria-label="Mostra/nascondi sessioni salvate"
          aria-pressed={layout.sidebarVisible}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M9 4v16" />
          </svg>
        </button>
        {tabs.map((t) => (
          <div
            key={t.key}
            className={`tab ${t.key === active ? 'active' : ''} ${t.status.state}`}
            onClick={() => setActive(t.key)}
            onAuxClick={(e) => e.button === 1 && closeTab(t.key)}
            title={t.status.state === 'closed' ? 'Disconnesso' : t.status.state === 'error' ? t.status.message : t.title}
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
        <button className="tab-new" onClick={() => setShowConnect(true)} title="Connessione rapida (Ctrl+T)">
          +
        </button>
        <div className="spacer" />
        <RecordBar />
        {activeTab?.sessionId && (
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

      <div className="main-row">
        {layout.sidebarVisible && (
          <>
            {sideTab === 'macros' ? (
              <MacroPanel header={sideTabs} />
            ) : sideTab === 'tunnels' ? (
              <TunnelPanel header={sideTabs} />
            ) : (
              <Sidebar header={sideTabs} onConnect={(id) => void connectSaved(id)} onQuickConnect={() => setShowConnect(true)} />
            )}
            <Splitter
              direction="col"
              onDrag={(x) => updateLayout({ sidebarWidth: Math.round(Math.max(170, Math.min(560, x))) })}
              onDoubleClick={() => updateLayout({ sidebarWidth: 250 })}
            />
          </>
        )}
        <div className="workspace">
          {tabs.map((t) => (
            <div key={t.key} className="tab-pane" data-session={t.sessionId} hidden={t.key !== active}>
              {t.sessionId && t.hostId ? (
                <SessionView
                  sessionId={t.sessionId}
                  hostId={t.hostId}
                  active={t.key === active}
                  closed={t.status.state === 'closed'}
                  viewMode={t.viewMode}
                />
              ) : (
                <div className="connecting">
                  {t.status.state === 'error' ? (
                    <>
                      <h3>Connessione a {t.title} non riuscita</h3>
                      <div className="error">{t.status.message}</div>
                      <div className="actions">
                        <button onClick={() => closeTab(t.key)}>Chiudi</button>
                        {t.savedId && (
                          <button className="primary" onClick={() => void connectSaved(t.savedId!, t.key)}>
                            Riprova
                          </button>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="dim">Connessione a {t.title}…</p>
                  )}
                </div>
              )}
            </div>
          ))}
          {tabs.length === 0 && !showConnect && (
            <div className="empty">
              <div className="empty-box">
                <p className="dim">
                  {layout.sidebarVisible ? 'Doppio clic su una sessione salvata per connetterti, oppure:' : 'Nessuna connessione aperta.'}
                </p>
                <button onClick={() => setShowConnect(true)}>Connessione rapida (Ctrl+T)</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {showConnect && (
        <ConnectDialog busy={connecting} error={error} onConnect={connect} onCancel={() => setShowConnect(false)} />
      )}
      <EditsBar />
      <QueuePanel />
      <PromptHost />
      <VaultHost />
    </div>
  )
}
