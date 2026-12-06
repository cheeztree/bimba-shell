import { useEffect, useRef, useState } from 'react'
import type { DockSide, FsRef, SessionId, ViewMode } from '@shared/ipc'
import { updateLayout, useSettings } from '../state/settings'
import { ContextMenu, type MenuItem } from './ContextMenu'
import { FilePanel } from './files/FilePanel'
import { Splitter } from './Splitter'
import { TerminalView } from './TerminalView'
import { MonitorBar } from './MonitorBar'
import { SyncDialog } from './files/SyncDialog'
import { dismissWatch, useSyncWatches } from '../state/sync'
import type { Places } from '@shared/restore'

interface Props {
  sessionId: SessionId
  hostId: string
  active: boolean
  closed: boolean
  viewMode: ViewMode
  /** Previous session: where terminal and panels were. */
  resume?: Places
  /** Terminal runs in tmux: it keeps its own folder, nothing to type. */
  tmux?: boolean
  /** Reports folders as they change (for the next start). */
  onPlaces?: (p: Partial<Places>) => void
}

/** POSIX single quotes. */
const shq = (s: string): string => "'" + s.split("'").join("'\\''") + "'"

// Bash and zsh: report the current folder with OSC 7 at every prompt. Leading space keeps it out of history.
const OSC7_HOOK =
  ` __wb_osc7(){ printf '\\033]7;file://%s%s\\033\\\\' "$HOSTNAME" "$PWD"; };` +
  ` PROMPT_COMMAND="__wb_osc7\${PROMPT_COMMAND:+;$PROMPT_COMMAND}";` +
  ` [ -n "$ZSH_VERSION" ] && precmd_functions+=(__wb_osc7); __wb_osc7\r`

const DOCK_LABELS: Record<DockSide, string> = { left: 'A sinistra', right: 'A destra', bottom: 'Sotto', hidden: 'Nascondi' }

export function SessionView({ sessionId, hostId, active, closed, viewMode, resume, tmux, onPlaces }: Props): React.JSX.Element {
  const placesRef = useRef(onPlaces)
  placesRef.current = onPlaces
  const report = (p: Partial<Places>): void => placesRef.current?.(p)
  // the folder is known only if the shell reported it, so it is a POSIX shell that understands cd
  const [startInput] = useState(() =>
    !tmux && resume?.term ? `${resume.hook ? OSC7_HOOK : ''} cd -- ${shq(resume.term)}\r` : undefined
  )
  const { layout } = useSettings()
  const remote: FsRef = { kind: 'remote', sessionId }
  const [cwd, setCwd] = useState<string | null>(null)
  const [follow, setFollow] = useState(true)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const termAreaRef = useRef<HTMLDivElement>(null)
  // Keep the file manager mounted once opened: switching views is instant and keeps its state.
  const [filesOpened, setFilesOpened] = useState(false)
  useEffect(() => {
    if (resume?.hook) report({ hook: true })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (viewMode === 'files') setFilesOpened(true)
  }, [viewMode])

  const dock = layout.sftpDock
  const dockMenu = (e: React.MouseEvent): void => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const items: MenuItem[] = [
      ...(['left', 'right', 'bottom', 'hidden'] as DockSide[]).map((d) => ({
        label: `Pannello SFTP: ${DOCK_LABELS[d].toLowerCase()}`,
        checked: dock === d,
        onClick: () => updateLayout({ sftpDock: d })
      })),
      { separator: true },
      { label: 'Segui la cartella del terminale', checked: follow, onClick: () => setFollow((f) => !f) },
      { label: 'Barra di monitoraggio del server', checked: layout.monitorBar, onClick: () => updateLayout({ monitorBar: !layout.monitorBar }) },
      {
        label: 'Attiva aggancio cartella nel terminale (bash/zsh)',
        onClick: () => {
          window.workbench.send('term:write', sessionId, OSC7_HOOK)
          report({ hook: true })
        }
      }
    ]
    setMenu({ x: r.right - 280, y: r.bottom + 2, items })
  }

  // Drag the SFTP panel by its title bar and drop it on the left, right or bottom edge.
  const [dockDrag, setDockDrag] = useState<{ over: DockSide | null } | null>(null)
  const zoneAt = (x: number, y: number): DockSide | null => {
    const r = termAreaRef.current?.getBoundingClientRect()
    if (!r || x < r.left || x > r.right || y < r.top || y > r.bottom) return null
    if (y > r.bottom - r.height * 0.3 && x > r.left + r.width * 0.25 && x < r.right - r.width * 0.25) return 'bottom'
    if (x < r.left + r.width * 0.25) return 'left'
    if (x > r.right - r.width * 0.25) return 'right'
    return y > r.top + r.height / 2 ? 'bottom' : null
  }
  const startDockDrag = (e: React.PointerEvent): void => {
    const t = e.target as HTMLElement
    if (e.button !== 0 || !t.closest('.fp-head') || t.closest('button, input, label, a')) return
    e.preventDefault() // no text selection while dragging
    window.getSelection()?.removeAllRanges()
    const x0 = e.clientX
    const y0 = e.clientY
    let dragging = false
    let over: DockSide | null = null
    const move = (ev: PointerEvent): void => {
      if (!dragging && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return
      dragging = true
      over = zoneAt(ev.clientX, ev.clientY)
      setDockDrag({ over })
    }
    const end = (drop: boolean): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('keydown', key, true)
      setDockDrag(null)
      if (drop && dragging && over && over !== dock) updateLayout({ sftpDock: over })
    }
    const up = (): void => end(true)
    const key = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') end(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('keydown', key, true)
  }

  const resizeDock = (pos: number): void => {
    const box = termAreaRef.current?.getBoundingClientRect()
    if (!box) return
    const size =
      dock === 'left' ? pos - box.left : dock === 'right' ? box.right - pos : box.bottom - pos
    const max = (dock === 'bottom' ? box.height : box.width) - 200
    updateLayout({ sftpSize: Math.round(Math.max(180, Math.min(max, size))) })
  }

  const sftpPanel =
    dock === 'hidden' ? null : (
      <div className={`dock dock-${dock}`} onPointerDown={startDockDrag} style={dock === 'bottom' ? { height: layout.sftpSize } : { width: layout.sftpSize }}>
        <FilePanel
          fsRef={remote}
          title="SFTP"
          initialPath={resume?.dock ?? ''}
          onPathChange={(p) => {
            if (p) report({ dock: p })
          }}
          active={false}
          onActivate={() => {}}
          bookmarkScope={hostId}
          compact={dock !== 'bottom'}
          followPath={follow ? cwd : null}
          headerExtra={
            <>
              <label className="toggle" title="Il pannello segue la cartella corrente del terminale (OSC 7)">
                <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
                <span className="toggle-track" />
                Segui terminale
              </label>
              <button className="icon" aria-label="Opzioni pannello" title="Posizione e opzioni del pannello" onClick={dockMenu}>
                ⋯
              </button>
            </>
          }
        />
      </div>
    )

  const splitter = dock === 'hidden' ? null : <Splitter direction={dock === 'bottom' ? 'row' : 'col'} onDrag={resizeDock} />

  return (
    <div className="session-view">
      <div ref={termAreaRef} className={`term-area dock-${dock}`} hidden={viewMode !== 'terminal'}>
        {dock === 'left' && (
          <>
            {sftpPanel}
            {splitter}
          </>
        )}
        <div className="term-main">
          <TerminalView sessionId={sessionId} active={active && viewMode === 'terminal'} closed={closed} onCwd={(p) => {
              setCwd(p)
              report({ term: p })
            }}
            startInput={startInput}
          />
          {dock === 'hidden' && (
            <button className="dock-reveal" onClick={() => updateLayout({ sftpDock: 'right' })} title="Mostra pannello SFTP">
              SFTP ⟨
            </button>
          )}
        </div>
        {(dock === 'right' || dock === 'bottom') && (
          <>
            {splitter}
            {sftpPanel}
          </>
        )}
        {dockDrag && (
          <div className="dock-drop" aria-hidden>
            {(['left', 'right', 'bottom'] as const).map((z) => (
              <div key={z} className={`dock-zone zone-${z} ${dockDrag.over === z ? 'over' : ''}`}>
                {DOCK_LABELS[z]}
              </div>
            ))}
          </div>
        )}
      </div>
      {filesOpened ? (
        <div className="files-area" hidden={viewMode !== 'files'}>
          <FilesView sessionId={sessionId} hostId={hostId} active={active && viewMode === 'files'} resume={resume} report={report} />
        </div>
      ) : null}
      {layout.monitorBar && !closed && <MonitorBar sessionId={sessionId} active={active} />}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  )
}

function FilesView({
  sessionId,
  hostId,
  active,
  resume,
  report
}: {
  sessionId: SessionId
  hostId: string
  active: boolean
  resume?: Places
  report: (p: Partial<Places>) => void
}): React.JSX.Element {
  const { layout } = useSettings()
  const [activePanel, setActivePanel] = useState<'local' | 'remote'>('remote')
  const [localHome, setLocalHome] = useState<string | null>(null)
  const [paths, setPaths] = useState({ local: resume?.local ?? '', remote: resume?.remote ?? '' })
  useEffect(() => {
    if (paths.local) report({ local: paths.local })
    if (paths.remote) report({ remote: paths.remote })
  }, [paths]) // eslint-disable-line react-hooks/exhaustive-deps
  const [goto, setGoto] = useState<{ local: { path: string; seq: number } | null; remote: { path: string; seq: number } | null }>({
    local: null,
    remote: null
  })
  const areaRef = useRef<HTMLDivElement>(null)
  const [syncMode, setSyncMode] = useState<'sync' | 'watch' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const watches = useSyncWatches().filter((w) => w.sessionId === sessionId)
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 5000)
    return () => clearTimeout(t)
  }, [notice])

  useEffect(() => {
    void window.workbench.invoke('fs:home', { kind: 'local' }).then(setLocalHome, () => setLocalHome(''))
  }, [])

  const commander = layout.filesLayout === 'commander'
  const onKey = (e: React.KeyboardEvent): boolean => {
    if (e.key === 'Tab' && commander && !e.ctrlKey) {
      setActivePanel((p) => (p === 'local' ? 'remote' : 'local'))
      return true
    }
    // Ctrl+[ / Ctrl+]: copy the local / remote folder path (also matches the physical keys on non-US layouts)
    if (e.ctrlKey && !e.shiftKey && (e.key === '[' || e.code === 'BracketLeft' || e.key === ']' || e.code === 'BracketRight')) {
      const which = e.key === '[' || e.code === 'BracketLeft' ? 'local' : 'remote'
      void window.workbench.invoke('clip:writeText', paths[which])
      return true
    }
    return false
  }
  /** A path pasted in one panel that belongs to the other: open it there. */
  const openPath = (target: 'local' | 'remote', path: string): boolean => {
    if (target === 'local' && localHome === null) return false
    setGoto((g) => ({ ...g, [target]: { path, seq: (g[target]?.seq ?? 0) + 1 } }))
    if (target === 'local' && !commander) updateLayout({ filesLayout: 'commander' })
    setActivePanel(target)
    return true
  }

  // Keys keep React from reusing the local panel as the remote one when the layout changes
  // (same slot, same component); initialPath resumes from the folder each panel was showing.
  const remotePanel = (
    <FilePanel
      key="remote"
      fsRef={{ kind: 'remote', sessionId }}
      title="Remoto"
      subtitle={hostId}
      initialPath={paths.remote}
      active={active && (!commander || activePanel === 'remote')}
      onActivate={() => setActivePanel('remote')}
      bookmarkScope={hostId}
      onUnhandledKey={onKey}
      onOpenPath={openPath}
      gotoRequest={goto.remote}
      onPathChange={(p) => setPaths((x) => ({ ...x, remote: p }))}
      otherPanel={commander && localHome !== null ? { fsRef: { kind: 'local' }, path: paths.local, title: 'Locale' } : undefined}
    />
  )
  const localPanel =
    localHome === null ? (
      <div className="file-panel" />
    ) : (
      <FilePanel
        key="local"
        fsRef={{ kind: 'local' }}
        title="Locale"
        subtitle="Questo PC"
        initialPath={paths.local || localHome}
        active={active && activePanel === 'local'}
        onActivate={() => setActivePanel('local')}
        bookmarkScope="local"
        onUnhandledKey={onKey}
        onOpenPath={openPath}
        gotoRequest={goto.local}
        onPathChange={(p) => setPaths((x) => ({ ...x, local: p }))}
        otherPanel={commander ? { fsRef: { kind: 'remote', sessionId }, path: paths.remote, title: 'Remoto' } : undefined}
      />
    )

  const leftIsLocal = layout.commanderLocalSide === 'left'
  const split = layout.commanderSplit

  return (
    <div className="files-view">
      <div className="files-toolbar">
        <div className="segmented" role="group" aria-label="Disposizione">
          <button className={!commander ? 'on' : ''} onClick={() => updateLayout({ filesLayout: 'explorer' })}>
            Explorer
          </button>
          <button className={commander ? 'on' : ''} onClick={() => updateLayout({ filesLayout: 'commander' })}>
            Commander
          </button>
        </div>
        {commander && (
          <button onClick={() => updateLayout({ commanderLocalSide: leftIsLocal ? 'right' : 'left' })} title="Scambia i pannelli">
            ⇄ Scambia pannelli
          </button>
        )}
        <button onClick={() => setSyncMode('sync')} disabled={localHome === null} title="Confronta una cartella del PC con una del server e trasferisci le differenze">
          ⇅ Sincronizza…
        </button>
        <button onClick={() => setSyncMode('watch')} disabled={localHome === null} title="Carica sul server ogni file salvato in una cartella del PC">
          ⟳ Mantieni aggiornato…
        </button>
        {notice && <span className="files-notice">{notice}</span>}
        <span className="spacer" />
        <label className="toggle">
          <input type="checkbox" checked={layout.showHidden} onChange={(e) => updateLayout({ showHidden: e.target.checked })} />
          <span className="toggle-track" />
          File nascosti <small>Ctrl+Alt+H</small>
        </label>
        <span className="hint">
          {commander ? 'F5 copia · F6 sposta · ' : ''}F2 rinomina · F7 nuova cartella · F8 elimina · Ctrl+C/X/V appunti{commander ? ' · Tab cambia pannello' : ''}
        </span>
      </div>
      {watches.map((w) => (
        <div key={w.id} className={`watch-bar ${w.state}`} role="status">
          <span className="watch-dot" aria-hidden />
          <span className="watch-text" title={`${w.localRoot} → ${w.remoteRoot}`}>
            {w.state === 'watching' ? 'Mantiene aggiornato' : 'Fermato'} <b>{w.localRoot}</b> → <b>{w.remoteRoot}</b>
            {' · '}
            {w.uploads} {w.uploads === 1 ? 'caricamento' : 'caricamenti'}
            {w.deleteExtra ? ` · ${w.deletes} eliminati` : ''}
            {w.lastFile ? ` · ultimo: ${w.lastFile}` : ''}
          </span>
          {w.error && <span className="watch-error">{w.error}</span>}
          {w.state === 'watching' ? (
            <button onClick={() => void window.workbench.invoke('sync:watchStop', w.id)}>■ Ferma</button>
          ) : (
            <button className="icon" aria-label="Chiudi" onClick={() => dismissWatch(w.id)}>
              ×
            </button>
          )}
        </div>
      ))}
      <div ref={areaRef} className="files-panels">
        {commander ? (
          <>
            <div style={{ flexBasis: `${split * 100}%` }} className="panel-slot">
              {leftIsLocal ? localPanel : remotePanel}
            </div>
            <Splitter
              direction="col"
              onDrag={(x) => {
                const r = areaRef.current!.getBoundingClientRect()
                updateLayout({ commanderSplit: Math.max(0.2, Math.min(0.8, (x - r.left) / r.width)) })
              }}
              onDoubleClick={() => updateLayout({ commanderSplit: 0.5 })}
            />
            <div style={{ flexBasis: `${(1 - split) * 100}%` }} className="panel-slot">
              {leftIsLocal ? remotePanel : localPanel}
            </div>
          </>
        ) : (
          <div className="panel-slot" style={{ flexBasis: '100%' }}>
            {remotePanel}
          </div>
        )}
      </div>
      {syncMode && localHome !== null && (
        <SyncDialog
          mode={syncMode}
          sessionId={sessionId}
          hostId={hostId}
          localPath={paths.local || localHome}
          remotePath={paths.remote}
          onClose={() => setSyncMode(null)}
          onDone={setNotice}
        />
      )}
    </div>
  )
}
