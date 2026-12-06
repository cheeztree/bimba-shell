import { useMemo, useRef, useState } from 'react'
import type { FolderOp, SavedSession, SavedState } from '@shared/ipc'
import { cleanIpcError, refreshVault, setSaved, useLibrary } from '../../state/library'
import { updateLayout, useSettings } from '../../state/settings'
import { ContextMenu, type MenuItem } from '../ContextMenu'
import { ConfirmDialog, TextPromptDialog } from '../files/FileDialogs'
import { ImportDialog } from './ImportDialog'
import { ExportDialog, ImportBackupDialog } from './BackupDialog'
import { SessionEditor } from './SessionEditor'
import { askChangeMaster, askUnlock, ensureVault } from './VaultDialogs'

type Row = { kind: 'folder'; path: string; name: string; depth: number; count: number } | { kind: 'session'; s: SavedSession; depth: number }
const keyOf = (r: Row): string => (r.kind === 'folder' ? `f:${r.path}` : `s:${r.s.id}`)
const parentOf = (f: string): string => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '')
const leaf = (f: string): string => f.slice(f.lastIndexOf('/') + 1)
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const inside = (f: string, root: string): boolean => f === root || f.startsWith(root + '/')

const matches = (s: SavedSession, q: string): boolean =>
  [s.name, s.host, s.username, `${s.username}@${s.host}`, s.folder].some((x) => x.toLowerCase().includes(q))

function buildRows(state: SavedState, collapsed: Set<string>, query: string): Row[] {
  const q = query.trim().toLowerCase()
  const sessions = q ? state.sessions.filter((s) => matches(s, q)) : state.sessions
  // With a search, show only the folders leading to a match, all expanded.
  const visibleFolders = q
    ? new Set(sessions.flatMap((s) => s.folder.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'))).filter(Boolean))
    : new Set(state.folders)
  const count = (f: string): number => state.sessions.filter((s) => inside(s.folder, f)).length
  const out: Row[] = []
  const walk = (parent: string, depth: number): void => {
    const subs = [...visibleFolders].filter((f) => parentOf(f) === parent).sort((a, b) => collator.compare(leaf(a), leaf(b)))
    for (const f of subs) {
      out.push({ kind: 'folder', path: f, name: leaf(f), depth, count: count(f) })
      if (q || !collapsed.has(f)) walk(f, depth + 1)
    }
    for (const s of sessions.filter((x) => x.folder === parent).sort((a, b) => collator.compare(a.name, b.name))) {
      out.push({ kind: 'session', s, depth })
    }
  }
  walk('', 0)
  return out
}

/** Drag payload for sessions/folders moved inside the sidebar. */
const DRAG_MIME = 'application/x-sshwb-saved'
let dragging: { kind: 'session'; id: string } | { kind: 'folder'; path: string } | null = null

type Dialog =
  | { kind: 'edit'; session?: SavedSession; folder?: string }
  | { kind: 'import' }
  | { kind: 'export' }
  | { kind: 'import-backup' }
  | { kind: 'new-folder'; parent: string }
  | { kind: 'rename-folder'; path: string }
  | { kind: 'delete-session'; s: SavedSession }
  | { kind: 'delete-folder'; path: string; count: number }
  | null

interface Props {
  onConnect: (id: string) => void
  onQuickConnect: () => void
  /** Sessioni | Macro switch, shared with the macro panel. */
  header?: React.ReactNode
}

export function Sidebar({ onConnect, onQuickConnect, header }: Props): React.JSX.Element {
  const { saved, vault } = useLibrary()
  const { layout } = useSettings()
  const collapsed = useMemo(() => new Set(layout.collapsedFolders), [layout.collapsedFolders])
  const [query, setQuery] = useState('')
  const rows = useMemo(() => buildRows(saved, collapsed, query), [saved, collapsed, query])
  const [selKey, setSelKey] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [dropKey, setDropKey] = useState<string | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)

  const selIndex = rows.findIndex((r) => keyOf(r) === selKey)
  const sel = selIndex >= 0 ? rows[selIndex] : null

  const run = async (fn: () => Promise<SavedState>): Promise<void> => {
    setError(null)
    try {
      setSaved(await fn())
    } catch (err) {
      setError(cleanIpcError(err))
    }
  }
  const folderOp = (op: FolderOp): Promise<void> => run(() => window.workbench.invoke('saved:folder', op))
  const flash = (msg: string): void => {
    setNotice(msg)
    setTimeout(() => setNotice((n) => (n === msg ? null : n)), 3000)
  }

  const toggleFolder = (path: string, open?: boolean): void => {
    const isOpen = !collapsed.has(path)
    if (open === isOpen) return
    updateLayout({ collapsedFolders: isOpen ? [...layout.collapsedFolders, path] : layout.collapsedFolders.filter((f) => f !== path) })
  }

  const connect = (s: SavedSession): void => onConnect(s.id)
  const activate = (r: Row): void => (r.kind === 'session' ? connect(r.s) : toggleFolder(r.path))
  const folderFor = (r: Row | null): string => (!r ? '' : r.kind === 'folder' ? r.path : r.s.folder)

  const select = (i: number): void => {
    const r = rows[Math.max(0, Math.min(rows.length - 1, i))]
    if (!r) return
    setSelKey(keyOf(r))
    treeRef.current?.querySelector(`[data-key="${CSS.escape(keyOf(r))}"]`)?.scrollIntoView({ block: 'nearest' })
  }

  const onTreeKey = (e: React.KeyboardEvent): void => {
    let handled = true
    if (e.key === 'ArrowDown') select(selIndex + 1)
    else if (e.key === 'ArrowUp') select(selIndex - 1)
    else if (e.key === 'Home') select(0)
    else if (e.key === 'End') select(rows.length - 1)
    else if (e.key === 'Enter' && sel) activate(sel)
    else if (e.key === 'ArrowRight' && sel?.kind === 'folder') toggleFolder(sel.path, true)
    else if (e.key === 'ArrowLeft' && sel) {
      if (sel.kind === 'folder' && !collapsed.has(sel.path) && !query) toggleFolder(sel.path, false)
      else {
        const p = sel.kind === 'folder' ? parentOf(sel.path) : sel.s.folder
        if (p) setSelKey(`f:${p}`)
      }
    } else if (e.key === 'F2' && sel) setDialog(sel.kind === 'session' ? { kind: 'edit', session: sel.s } : { kind: 'rename-folder', path: sel.path })
    else if (e.key === 'Delete' && sel)
      setDialog(sel.kind === 'session' ? { kind: 'delete-session', s: sel.s } : { kind: 'delete-folder', path: sel.path, count: sel.count })
    else if (e.key === 'Insert') setDialog({ kind: 'edit', folder: folderFor(sel) })
    else handled = false
    if (handled) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const transferItems = (): MenuItem[] => [
    { label: 'Importa da ~/.ssh/config o PuTTY…', onClick: () => setDialog({ kind: 'import' }) },
    { separator: true },
    { label: 'Esporta server e impostazioni…', onClick: () => setDialog({ kind: 'export' }) },
    { label: 'Importa da un file esportato…', onClick: () => setDialog({ kind: 'import-backup' }) }
  ]

  const vaultItems = (): MenuItem[] => {
    if (vault.state === 'none') return [{ label: 'Imposta master password…', onClick: () => void ensureVault() }]
    if (vault.state === 'locked') return [{ label: 'Sblocca password salvate…', onClick: () => void askUnlock() }]
    return [
      {
        label: 'Blocca password salvate',
        onClick: () => void window.workbench.invoke('vault:lock').then(() => refreshVault())
      },
      { label: 'Cambia master password…', onClick: () => void askChangeMaster() },
      {
        label: 'Ricorda su questo PC',
        checked: vault.remembered,
        onClick: () =>
          void (vault.remembered ? window.workbench.invoke('vault:forget').then(() => refreshVault()) : askUnlock('Inserisci la master password per ricordarla su questo PC.', true))
      }
    ]
  }

  const openMenu = (e: React.MouseEvent, r: Row | null): void => {
    e.preventDefault()
    e.stopPropagation()
    if (r) setSelKey(keyOf(r))
    const here = folderFor(r)
    let items: MenuItem[]
    if (r?.kind === 'session') {
      const s = r.s
      items = [
        { label: 'Connetti', shortcut: 'Invio', onClick: () => connect(s) },
        { separator: true },
        { label: 'Modifica…', shortcut: 'F2', onClick: () => setDialog({ kind: 'edit', session: s }) },
        { label: 'Duplica', onClick: () => void run(() => window.workbench.invoke('saved:duplicate', s.id)) },
        { label: 'Elimina…', shortcut: 'Canc', onClick: () => setDialog({ kind: 'delete-session', s }) },
        { separator: true },
        { label: 'Nuova sessione qui…', shortcut: 'Ins', onClick: () => setDialog({ kind: 'edit', folder: here }) },
        { label: 'Nuova cartella qui…', onClick: () => setDialog({ kind: 'new-folder', parent: here }) }
      ]
      if (s.folder) items.push({ label: 'Sposta fuori dalle cartelle', onClick: () => void run(() => window.workbench.invoke('saved:move', [s.id], '')) })
    } else if (r?.kind === 'folder') {
      items = [
        { label: 'Nuova sessione qui…', shortcut: 'Ins', onClick: () => setDialog({ kind: 'edit', folder: r.path }) },
        { label: 'Nuova sottocartella…', onClick: () => setDialog({ kind: 'new-folder', parent: r.path }) },
        { separator: true },
        { label: 'Rinomina…', shortcut: 'F2', onClick: () => setDialog({ kind: 'rename-folder', path: r.path }) },
        { label: 'Elimina…', shortcut: 'Canc', onClick: () => setDialog({ kind: 'delete-folder', path: r.path, count: r.count }) }
      ]
    } else {
      items = [
        { label: 'Nuova sessione…', shortcut: 'Ins', onClick: () => setDialog({ kind: 'edit' }) },
        { label: 'Nuova cartella…', onClick: () => setDialog({ kind: 'new-folder', parent: '' }) },
        ...transferItems(),
        { separator: true },
        { label: 'Connessione rapida…', shortcut: 'Ctrl+T', onClick: onQuickConnect }
      ]
    }
    setMenu({ x: e.clientX, y: e.clientY, items: [...items, { separator: true }, ...vaultItems()] })
  }

  // ---- drag & drop inside the tree ----
  const dropTargetFolder = (r: Row | null): string | null => {
    const target = r ? (r.kind === 'folder' ? r.path : r.s.folder) : ''
    const d = dragging
    if (!d) return null
    if (d.kind === 'session') {
      const s = saved.sessions.find((x) => x.id === d.id)
      return s && s.folder !== target ? target : null
    }
    // a folder can't go inside itself, nor stay where it is
    return inside(target, d.path) || parentOf(d.path) === target ? null : target
  }
  const onDragOver = (e: React.DragEvent, r: Row | null): void => {
    if (!e.dataTransfer.types.includes(DRAG_MIME)) return
    e.stopPropagation()
    const t = dropTargetFolder(r)
    if (t === null) {
      setDropKey(null)
      return
    }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDropKey(t ? `f:${t}` : 'root')
  }
  const onDrop = (e: React.DragEvent, r: Row | null): void => {
    e.preventDefault()
    e.stopPropagation()
    setDropKey(null)
    const t = dropTargetFolder(r)
    const d = dragging
    dragging = null
    if (t === null || !d) return
    if (d.kind === 'session') void run(() => window.workbench.invoke('saved:move', [d.id], t))
    else void folderOp({ kind: 'rename', from: d.path, to: t ? `${t}/${leaf(d.path)}` : leaf(d.path) })
  }

  const vaultLabel = vault.state === 'unlocked' ? 'Password sbloccate' : vault.state === 'locked' ? 'Password bloccate' : 'Nessuna master password'

  return (
    <aside className="sidebar" style={{ width: layout.sidebarWidth }} aria-label="Sessioni salvate">
      {header}
      <div className="sb-search">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.5-3.5" />
        </svg>
        <input
          placeholder="Cerca sessioni…"
          value={query}
          aria-label="Cerca sessioni"
          onChange={(e) => {
            setQuery(e.target.value)
            setSelKey(null)
          }}
          onKeyDown={(e) => {
            const first = rows.find((r) => r.kind === 'session')
            if (e.key === 'Enter' && first?.kind === 'session') connect(first.s)
            else if (e.key === 'ArrowDown') {
              e.preventDefault()
              treeRef.current?.focus()
              select(0)
            } else if (e.key === 'Escape') setQuery('')
          }}
        />
      </div>
      <div
        ref={treeRef}
        className={`sb-tree ${dropKey === 'root' ? 'drop-root' : ''}`}
        role="tree"
        tabIndex={0}
        data-dropzone
        onKeyDown={onTreeKey}
        onContextMenu={(e) => openMenu(e, null)}
        onDragOver={(e) => onDragOver(e, null)}
        onDragLeave={(e) => {
          if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDropKey(null)
        }}
        onDrop={(e) => onDrop(e, null)}
      >
        {rows.map((r) => {
          const k = keyOf(r)
          const isFolder = r.kind === 'folder'
          const open = isFolder && (!!query || !collapsed.has(r.path))
          return (
            <div
              key={k}
              data-key={k}
              role="treeitem"
              aria-expanded={isFolder ? open : undefined}
              aria-selected={k === selKey}
              className={`sb-row ${isFolder ? 'folder' : 'session'} ${k === selKey ? 'sel' : ''} ${isFolder && dropKey === k ? 'drop' : ''}`}
              style={{ paddingLeft: 8 + r.depth * 14 }}
              title={r.kind === 'session' ? `${r.s.username ? r.s.username + '@' : ''}${r.s.host}${r.s.port !== 22 ? ':' + r.s.port : ''}` : undefined}
              draggable
              onDragStart={(e) => {
                dragging = r.kind === 'session' ? { kind: 'session', id: r.s.id } : { kind: 'folder', path: r.path }
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData(DRAG_MIME, k)
              }}
              onDragEnd={() => {
                dragging = null
                setDropKey(null)
              }}
              onDragOver={(e) => onDragOver(e, r)}
              onDrop={(e) => onDrop(e, r)}
              onMouseDown={() => setSelKey(k)}
              onClick={() => isFolder && toggleFolder(r.path)}
              onDoubleClick={() => r.kind === 'session' && connect(r.s)}
              onContextMenu={(e) => openMenu(e, r)}
            >
              {isFolder ? (
                <>
                  <span className="sb-twisty" aria-hidden="true">
                    {open ? '▾' : '▸'}
                  </span>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#d9a441" strokeWidth="2" aria-hidden="true">
                    <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z" />
                  </svg>
                  <span className="sb-name">{r.name}</span>
                  <span className="sb-meta">{r.count || ''}</span>
                </>
              ) : (
                <>
                  <span className="sb-twisty" />
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#7cb7ff" strokeWidth="2" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="7" rx="1.5" />
                    <rect x="3" y="13" width="18" height="7" rx="1.5" />
                    <path d="M7 7.5h.01M7 16.5h.01" />
                  </svg>
                  <span className="sb-name">{r.s.name}</span>
                  {r.s.hasSecret && (
                    <span className="sb-meta" title="Password salvata (cifrata)">
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-label="password salvata">
                        <rect x="5" y="11" width="14" height="10" rx="2" />
                        <path d="M8 11V7a4 4 0 018 0v4" />
                      </svg>
                    </span>
                  )}
                </>
              )}
            </div>
          )
        })}
        {saved.sessions.length === 0 && !query && (
          <div className="sb-empty">
            Nessuna sessione salvata.
            <br />
            Creane una o importale da OpenSSH / PuTTY.
          </div>
        )}
        {query && !rows.length && <div className="sb-empty">Nessuna sessione trovata</div>}
      </div>
      {error && (
        <div className="fp-error" role="alert">
          {error}
          <button className="icon" aria-label="Chiudi" onClick={() => setError(null)}>
            ×
          </button>
        </div>
      )}
      {notice && <div className="sb-notice">{notice}</div>}
      <div className="sb-foot">
        <button className="primary" onClick={() => setDialog({ kind: 'edit', folder: folderFor(sel) })}>
          + Nuova sessione
        </button>
        <button
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
            setMenu({ x: r.left, y: r.top - 4 - 30 * transferItems().length, items: transferItems() })
          }}
        >
          Importa / Esporta…
        </button>
        <button
          className={`sb-vault ${vault.state}`}
          title="Master password"
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
            setMenu({ x: r.left, y: r.top - 4 - 30 * vaultItems().length, items: vaultItems() })
          }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
            <rect x="5" y="11" width="14" height="10" rx="2" />
            <path d={vault.state === 'unlocked' ? 'M8 11V7a4 4 0 017.5-2' : 'M8 11V7a4 4 0 018 0v4'} />
          </svg>
          {vaultLabel}
        </button>
      </div>

      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {dialog?.kind === 'edit' && (
        <SessionEditor
          initial={dialog.session}
          defaultFolder={dialog.folder}
          folders={saved.folders}
          onClose={() => setDialog(null)}
          onSaved={(state, id, andConnect) => {
            setSaved(state)
            setDialog(null)
            setSelKey(`s:${id}`)
            if (andConnect) onConnect(id)
          }}
        />
      )}
      {dialog?.kind === 'import' && (
        <ImportDialog
          onClose={() => setDialog(null)}
          onDone={(state, n) => {
            setSaved(state)
            setDialog(null)
            flash(`${n} ${n === 1 ? 'sessione importata' : 'sessioni importate'}`)
          }}
        />
      )}
      {dialog?.kind === 'export' && (
        <ExportDialog
          onClose={() => setDialog(null)}
          onDone={(msg) => {
            setDialog(null)
            flash(msg)
          }}
        />
      )}
      {dialog?.kind === 'import-backup' && (
        <ImportBackupDialog
          onClose={() => setDialog(null)}
          onDone={(msg) => {
            setDialog(null)
            flash(msg)
          }}
        />
      )}
      {dialog?.kind === 'new-folder' && (
        <TextPromptDialog
          title={dialog.parent ? `Nuova cartella in "${dialog.parent}"` : 'Nuova cartella'}
          label="Nome"
          initial="Nuova cartella"
          validate={(v) => (!v.trim() || v.includes('/') ? 'Nome non valido' : saved.folders.includes(dialog.parent ? `${dialog.parent}/${v.trim()}` : v.trim()) ? 'Esiste già' : null)}
          onCancel={() => setDialog(null)}
          onSubmit={(v) => {
            const path = dialog.parent ? `${dialog.parent}/${v}` : v
            setDialog(null)
            void folderOp({ kind: 'create', path }).then(() => setSelKey(`f:${path}`))
          }}
        />
      )}
      {dialog?.kind === 'rename-folder' && (
        <TextPromptDialog
          title="Rinomina cartella"
          label="Nome"
          initial={leaf(dialog.path)}
          validate={(v) => (!v.trim() || v.includes('/') ? 'Nome non valido' : null)}
          onCancel={() => setDialog(null)}
          onSubmit={(v) => {
            const parent = parentOf(dialog.path)
            const to = parent ? `${parent}/${v}` : v
            setDialog(null)
            void folderOp({ kind: 'rename', from: dialog.path, to }).then(() => setSelKey(`f:${to}`))
          }}
        />
      )}
      {dialog?.kind === 'delete-session' && (
        <ConfirmDialog
          danger
          title="Elimina sessione"
          confirmLabel="Elimina"
          message={
            <p>
              Eliminare la sessione <b>{dialog.s.name}</b>
              {dialog.s.hasSecret ? ' e la sua password salvata' : ''}?
            </p>
          }
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const id = dialog.s.id
            setDialog(null)
            void run(() => window.workbench.invoke('saved:delete', [id]))
          }}
        />
      )}
      {dialog?.kind === 'delete-folder' && (
        <ConfirmDialog
          danger
          title="Elimina cartella"
          confirmLabel="Elimina"
          message={
            <p>
              Eliminare la cartella <b>{dialog.path}</b>
              {dialog.count === 1 ? ' e la sessione che contiene' : dialog.count ? ` e le ${dialog.count} sessioni che contiene` : ''}?
            </p>
          }
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const path = dialog.path
            setDialog(null)
            void folderOp({ kind: 'delete', path })
          }}
        />
      )}
    </aside>
  )
}
