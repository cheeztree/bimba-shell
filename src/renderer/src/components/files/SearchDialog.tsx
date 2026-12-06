import { useEffect, useRef, useState } from 'react'
import type { FileEntry, FsRef } from '@shared/ipc'
import { SEARCH_LIMIT, type SearchQuery, type SearchUpdate } from '@shared/search'
import { formatDate, formatSize, isDirLike } from '../../lib/format'
import { parentPath, sepOf } from '../../lib/paths'
import { cleanIpcError } from '../../state/library'
import { ContextMenu, type MenuItem } from '../ContextMenu'

interface Props {
  fsRef: FsRef
  /** Folder the search starts from (the panel's current folder). */
  root: string
  /** Show the entry in the panel: go to its folder and select it. */
  onReveal: (e: FileEntry) => void
  onOpenDir: (path: string) => void
  onEdit: (e: FileEntry) => void
  onClose: () => void
}

// Last query, kept for the whole session so Ctrl+F reopens the previous search.
let lastQuery: Omit<SearchQuery, 'root'> = { mask: '', kind: 'any', modifiedDays: 0, hidden: false }

const STATE_TEXT: Record<SearchUpdate['state'], string> = {
  running: 'Ricerca…',
  done: 'Finito',
  cancelled: 'Interrotta',
  limit: `Fermata a ${SEARCH_LIMIT} risultati: restringi la ricerca`,
  error: 'Errore'
}

/** "Cerca file" (Ctrl+F in a panel): by name, type and date, in the current folder and below. */
export function SearchDialog({ fsRef, root, onReveal, onOpenDir, onEdit, onClose }: Props): React.JSX.Element {
  const sep = sepOf(fsRef)
  const [q, setQ] = useState(lastQuery)
  const [from, setFrom] = useState(root)
  const [hits, setHits] = useState<FileEntry[]>([])
  const [status, setStatus] = useState<SearchUpdate | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sel, setSel] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const runId = useRef<string | null>(null)
  const [running, setRunning] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(
    () =>
      window.workbench.on('search:update', (u) => {
        if (u.id !== runId.current) return
        if (u.hits.length) setHits((h) => [...h, ...u.hits])
        setStatus(u)
        if (u.state !== 'running') {
          runId.current = null
          setRunning(false)
        }
      }),
    []
  )
  // closing the dialog stops the search
  useEffect(() => () => void (runId.current && window.workbench.invoke('search:cancel', runId.current)), [])

  const start = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (runId.current) void window.workbench.invoke('search:cancel', runId.current)
    lastQuery = q
    setHits([])
    setSel(0)
    setError(null)
    setStatus(null)
    setRunning(true)
    try {
      runId.current = await window.workbench.invoke('search:start', fsRef, { ...q, root: from.trim() || root })
    } catch (err) {
      setError(cleanIpcError(err))
      setRunning(false)
    }
  }
  const stop = (): void => {
    if (runId.current) void window.workbench.invoke('search:cancel', runId.current)
  }

  const folderOf = (e: FileEntry): string => parentPath(sep, e.path) ?? e.path
  const shownFolder = (e: FileEntry): string => {
    const f = folderOf(e)
    const base = from.trim() || root
    return f.startsWith(base) && f.length > base.length ? '…' + f.slice(base.replace(/[\\/]$/, '').length) : f
  }
  const reveal = (e: FileEntry): void => {
    onReveal(e)
    onClose()
  }
  const items = (e: FileEntry): MenuItem[] => [
    { label: 'Mostra nel pannello', shortcut: 'Invio', onClick: () => reveal(e) },
    ...(isDirLike(e)
      ? [{ label: 'Apri cartella', onClick: () => (onOpenDir(e.path), onClose()) }]
      : [{ label: 'Modifica', shortcut: 'F4', onClick: () => onEdit(e) }]),
    { separator: true as const },
    { label: 'Copia percorso', onClick: () => void window.workbench.invoke('clip:writeText', e.path) }
  ]

  const onListKey = (e: React.KeyboardEvent): void => {
    const h = hits[sel]
    if (e.key === 'ArrowDown') setSel((s) => Math.min(hits.length - 1, s + 1))
    else if (e.key === 'ArrowUp') setSel((s) => Math.max(0, s - 1))
    else if (e.key === 'Enter' && h) reveal(h)
    else if (e.key === 'F4' && h && !isDirLike(h)) onEdit(h)
    else return
    e.preventDefault()
  }
  useEffect(() => {
    listRef.current?.querySelector('.sr-row.sel')?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  return (
    <div
      className="modal-backdrop"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !menu) {
          e.stopPropagation()
          if (running) stop()
          else onClose()
        }
      }}
    >
      <div className="modal search-dialog" role="dialog" aria-label="Cerca file">
        <h2>Cerca file</h2>
        <form className="sr-form" onSubmit={(e) => void start(e)}>
          <label className="sr-mask">
            Nome
            <input autoFocus value={q.mask} onChange={(e) => setQ({ ...q, mask: e.target.value })} placeholder="*.log;*.conf  oppure una parte del nome" />
          </label>
          <label className="sr-from">
            In
            <input value={from} onChange={(e) => setFrom(e.target.value)} spellCheck={false} />
          </label>
          <div className="sr-opts">
            <select value={q.kind} onChange={(e) => setQ({ ...q, kind: e.target.value as SearchQuery['kind'] })} aria-label="Tipo">
              <option value="any">File e cartelle</option>
              <option value="file">Solo file</option>
              <option value="dir">Solo cartelle</option>
            </select>
            <select value={q.modifiedDays} onChange={(e) => setQ({ ...q, modifiedDays: Number(e.target.value) })} aria-label="Modificati">
              <option value={0}>Qualsiasi data</option>
              <option value={1}>Modificati nelle ultime 24 ore</option>
              <option value={7}>… negli ultimi 7 giorni</option>
              <option value={30}>… negli ultimi 30 giorni</option>
              <option value={365}>… nell'ultimo anno</option>
            </select>
            <label className="check">
              <input type="checkbox" checked={q.hidden} onChange={(e) => setQ({ ...q, hidden: e.target.checked })} />
              <span>Anche nascosti</span>
            </label>
            <span className="spacer" />
            {running ? (
              <button type="button" onClick={stop}>
                ■ Ferma
              </button>
            ) : (
              <button type="submit" className="primary">
                Cerca
              </button>
            )}
          </div>
        </form>
        <div className="sr-list" ref={listRef} tabIndex={0} onKeyDown={onListKey} role="listbox" aria-label="Risultati">
          {hits.map((h, i) => (
            <div
              key={h.path}
              className={`sr-row ${i === sel ? 'sel' : ''}`}
              role="option"
              aria-selected={i === sel}
              title={h.path}
              onMouseDown={() => setSel(i)}
              onDoubleClick={() => reveal(h)}
              onContextMenu={(e) => {
                e.preventDefault()
                setSel(i)
                setMenu({ x: e.clientX, y: e.clientY, items: items(h) })
              }}
            >
              <span className="sr-name">
                {isDirLike(h) ? '📁 ' : ''}
                {h.name}
              </span>
              <span className="sr-dir">{shownFolder(h)}</span>
              <span className="sr-size">{isDirLike(h) ? '' : formatSize(h.size)}</span>
              <span className="sr-date">{formatDate(h.mtime)}</span>
            </div>
          ))}
          {!hits.length && status && status.state !== 'running' && <div className="fp-empty">Nessun risultato</div>}
        </div>
        <div className="sr-status" role="status">
          {error ?? (status
            ? `${STATE_TEXT[status.state]} · ${hits.length} ${hits.length === 1 ? 'trovato' : 'trovati'} · ${status.dirs} cartelle esaminate${status.skipped ? ` · ${status.skipped} non leggibili` : ''}${status.state === 'running' && status.current ? ` · ${status.current}` : ''}${status.error ? ` · ${status.error}` : ''}`
            : running
              ? 'Ricerca…'
              : 'Invio per cercare. Doppio clic su un risultato per mostrarlo nel pannello.')}
        </div>
        <div className="actions">
          <button type="button" onClick={onClose}>
            Chiudi
          </button>
        </div>
      </div>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  )
}
