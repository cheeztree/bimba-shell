import { useMemo, useState } from 'react'
import type { SessionId } from '@shared/ipc'
import { DEFAULT_EXCLUDE, type SyncAction, type SyncCompare, type SyncDirection, type SyncInfo, type SyncOptions } from '@shared/sync'
import { formatDate, formatSize } from '../../lib/format'
import { cleanIpcError } from '../../state/library'

interface Props {
  mode: 'sync' | 'watch'
  sessionId: SessionId
  hostId: string
  localPath: string
  remotePath: string
  onClose: () => void
  /** Short message for the panel ("12 trasferimenti in coda"). */
  onDone: (message: string) => void
}

// Options of the last run, for the whole session (the mirror delete is never remembered).
let last: Pick<SyncOptions, 'direction' | 'compare' | 'exclude' | 'hidden'> = { direction: 'upload', compare: 'mtime', exclude: DEFAULT_EXCLUDE, hidden: true }

const KIND: Record<SyncAction['kind'], { icon: string; label: string }> = {
  upload: { icon: '→', label: 'Carica sul server' },
  download: { icon: '←', label: 'Scarica sul PC' },
  'delete-remote': { icon: '✕', label: 'Elimina sul server' },
  'delete-local': { icon: '✕', label: 'Elimina sul PC' },
  conflict: { icon: '⚠', label: 'Da risolvere a mano' }
}
const REASON: Record<SyncAction['reason'], string> = {
  new: 'nuovo',
  newer: 'più recente',
  different: 'dimensione diversa',
  orphan: "non c'è nell'origine",
  type: 'file da una parte, cartella dall’altra',
  'same-time': 'stessa data, dimensione diversa'
}
const info = (i: SyncInfo | undefined): string => (!i ? '—' : i.isDir ? 'cartella' : `${formatSize(i.size)} · ${formatDate(i.mtime)}`)

/** "Sincronizza" (compare, preview, run) and "Mantieni aggiornata la cartella remota" (watch local changes). */
export function SyncDialog({ mode, sessionId, hostId, localPath, remotePath, onClose, onDone }: Props): React.JSX.Element {
  const [localRoot, setLocalRoot] = useState(localPath)
  const [remoteRoot, setRemoteRoot] = useState(remotePath)
  const [direction, setDirection] = useState<SyncDirection>(mode === 'watch' ? 'upload' : last.direction)
  const [compare, setCompare] = useState<SyncCompare>(last.compare)
  const [deleteExtra, setDeleteExtra] = useState(false)
  const [exclude, setExclude] = useState(last.exclude)
  const [hidden, setHidden] = useState(last.hidden)
  const [syncFirst, setSyncFirst] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [actions, setActions] = useState<SyncAction[] | null>(null)
  const [off, setOff] = useState<Set<string>>(new Set())

  const opts = (): SyncOptions => ({
    localRoot: localRoot.trim(),
    remoteRoot: remoteRoot.trim(),
    direction: mode === 'watch' ? 'upload' : direction,
    compare,
    deleteExtra: direction !== 'both' && deleteExtra,
    exclude,
    hidden
  })
  const remember = (): void => {
    last = { direction: mode === 'watch' ? last.direction : direction, compare, exclude, hidden }
  }

  const runCompare = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setError(null)
    setBusy('Confronto delle cartelle…')
    remember()
    try {
      const a = await window.workbench.invoke('sync:compare', sessionId, opts())
      setActions(a)
      setOff(new Set(a.filter((x) => x.kind === 'conflict').map((x) => x.rel)))
    } catch (err) {
      setError(cleanIpcError(err))
    } finally {
      setBusy(null)
    }
  }

  const chosen = useMemo(() => (actions ?? []).filter((a) => a.kind !== 'conflict' && !off.has(a.rel)), [actions, off])
  const summary = (list: SyncAction[]): string => {
    const n = (k: SyncAction['kind']): SyncAction[] => list.filter((a) => a.kind === k)
    const bytes = (l: SyncAction[], side: 'local' | 'remote'): number => l.reduce((s, a) => s + (a[side]?.isDir ? 0 : (a[side]?.size ?? 0)), 0)
    const parts: string[] = []
    if (n('upload').length) parts.push(`${n('upload').length} da caricare (${formatSize(bytes(n('upload'), 'local'))}${n('upload').some((a) => a.isDir) ? ' + cartelle' : ''})`)
    if (n('download').length) parts.push(`${n('download').length} da scaricare (${formatSize(bytes(n('download'), 'remote'))}${n('download').some((a) => a.isDir) ? ' + cartelle' : ''})`)
    if (n('delete-remote').length) parts.push(`${n('delete-remote').length} da eliminare sul server`)
    if (n('delete-local').length) parts.push(`${n('delete-local').length} da eliminare sul PC`)
    return parts.join(' · ') || 'Niente da fare'
  }

  const runExecute = async (): Promise<void> => {
    setBusy('Avvio…')
    setError(null)
    try {
      const r = await window.workbench.invoke('sync:execute', sessionId, opts(), chosen)
      if (r.errors.length) {
        setError(r.errors.join('\n'))
        setBusy(null)
        return
      }
      onDone(`Sincronizzazione: ${r.transfers} ${r.transfers === 1 ? 'trasferimento' : 'trasferimenti'} in coda${r.deleted ? `, ${r.deleted} eliminati` : ''}`)
      onClose()
    } catch (err) {
      setError(cleanIpcError(err))
      setBusy(null)
    }
  }

  const startWatch = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setError(null)
    remember()
    try {
      if (syncFirst) {
        setBusy('Sincronizzazione iniziale…')
        const first = await window.workbench.invoke('sync:compare', sessionId, opts())
        const todo = first.filter((a) => a.kind !== 'conflict')
        if (todo.length) await window.workbench.invoke('sync:execute', sessionId, opts(), todo)
      }
      setBusy('Avvio…')
      await window.workbench.invoke('sync:watchStart', sessionId, opts())
      onDone(`La cartella remota viene mantenuta aggiornata con ${localRoot.trim()}`)
      onClose()
    } catch (err) {
      setError(cleanIpcError(err))
      setBusy(null)
    }
  }

  const toggle = (rel: string): void =>
    setOff((s) => {
      const n = new Set(s)
      if (n.has(rel)) n.delete(rel)
      else n.add(rel)
      return n
    })

  const folders = (
    <>
      <label>
        Cartella su questo PC
        <input value={localRoot} onChange={(e) => setLocalRoot(e.target.value)} spellCheck={false} className="mono" />
      </label>
      <label>
        Cartella sul server ({hostId})
        <input value={remoteRoot} onChange={(e) => setRemoteRoot(e.target.value)} spellCheck={false} className="mono" />
      </label>
    </>
  )
  const filters = (
    <>
      <label>
        Escludi (nomi in qualsiasi cartella, separati da ;)
        <input value={exclude} onChange={(e) => setExclude(e.target.value)} spellCheck={false} className="mono" />
      </label>
      <label className="check">
        <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
        <span>Includi i file nascosti (.htaccess, .env…)</span>
      </label>
    </>
  )

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && !busy && onClose()}>
      {mode === 'watch' ? (
        <form className="modal sync-dialog" onSubmit={(e) => void startWatch(e)} aria-label="Mantieni aggiornata la cartella remota">
          <h2>Mantieni aggiornata la cartella remota</h2>
          <small className="dim">
            Ogni file creato o salvato nella cartella del PC viene caricato sul server poco dopo, finché la sessione resta aperta o finché non lo fermi.
          </small>
          {folders}
          {filters}
          <label className="check">
            <input type="checkbox" checked={syncFirst} onChange={(e) => setSyncFirst(e.target.checked)} />
            <span>Prima carica i file più recenti del PC (sincronizzazione iniziale)</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={deleteExtra} onChange={(e) => setDeleteExtra(e.target.checked)} />
            <span>Quando elimini un file sul PC, eliminalo anche sul server</span>
          </label>
          {error && <div className="error pre">{error}</div>}
          <div className="actions">
            {busy && <span className="dim sync-busy">{busy}</span>}
            <button type="button" onClick={onClose} disabled={!!busy}>
              Annulla
            </button>
            <button type="submit" className="primary" disabled={!!busy || !localRoot.trim() || !remoteRoot.trim()}>
              Avvia
            </button>
          </div>
        </form>
      ) : !actions ? (
        <form className="modal sync-dialog" onSubmit={(e) => void runCompare(e)} aria-label="Sincronizza cartelle">
          <h2>Sincronizza cartelle</h2>
          {folders}
          <div className="segmented sync-dir" role="radiogroup" aria-label="Direzione">
            {(
              [
                ['upload', 'PC → server'],
                ['download', 'Server → PC'],
                ['both', 'Entrambe']
              ] as const
            ).map(([d, l]) => (
              <button key={d} type="button" role="radio" aria-checked={direction === d} className={direction === d ? 'on' : ''} onClick={() => setDirection(d)}>
                {l}
              </button>
            ))}
          </div>
          <label>
            Copia un file quando
            <select value={compare} onChange={(e) => setCompare(e.target.value as SyncCompare)}>
              <option value="mtime">è più recente (data di modifica)</option>
              <option value="mtime-size">è più recente o ha dimensione diversa</option>
              <option value="size">ha dimensione diversa</option>
            </select>
          </label>
          {filters}
          {direction !== 'both' && (
            <label className="check">
              <input type="checkbox" checked={deleteExtra} onChange={(e) => setDeleteExtra(e.target.checked)} />
              <span>
                Elimina {direction === 'upload' ? 'sul server' : 'sul PC'} ciò che non c'è {direction === 'upload' ? 'sul PC' : 'sul server'} (copia speculare)
              </span>
            </label>
          )}
          <small className="dim">Prima del trasferimento vedrai l'elenco delle operazioni e potrai deselezionarle.</small>
          {error && <div className="error pre">{error}</div>}
          <div className="actions">
            {busy && <span className="dim sync-busy">{busy}</span>}
            <button type="button" onClick={onClose} disabled={!!busy}>
              Annulla
            </button>
            <button type="submit" className="primary" disabled={!!busy || !localRoot.trim() || !remoteRoot.trim()}>
              Confronta
            </button>
          </div>
        </form>
      ) : (
        <div className="modal sync-dialog sync-preview" role="dialog" aria-label="Anteprima sincronizzazione">
          <h2>Anteprima sincronizzazione</h2>
          <div className="dim sync-roots">
            {localRoot} {direction === 'upload' ? '→' : direction === 'download' ? '←' : '⇄'} {remoteRoot}
          </div>
          {actions.length ? (
            <div className="sync-list" role="list">
              {actions.map((a) => {
                const k = KIND[a.kind]
                const disabled = a.kind === 'conflict'
                return (
                  <label key={a.rel} className={`sync-row k-${a.kind} ${off.has(a.rel) ? 'off' : ''}`} role="listitem" title={`${k.label}: ${REASON[a.reason]}`}>
                    <input type="checkbox" checked={!off.has(a.rel)} disabled={disabled} onChange={() => toggle(a.rel)} />
                    <span className="sync-icon" aria-label={k.label}>
                      {k.icon}
                    </span>
                    <span className="sync-rel">
                      {a.rel}
                      {a.isDir ? '/' : ''}
                    </span>
                    <span className="sync-why">{REASON[a.reason]}</span>
                    <span className="sync-side">PC: {info(a.local)}</span>
                    <span className="sync-side">Server: {info(a.remote)}</span>
                  </label>
                )
              })}
            </div>
          ) : (
            <div className="fp-empty">Le cartelle sono già sincronizzate.</div>
          )}
          <div className="sync-summary">{summary(chosen)}</div>
          {chosen.some((a) => a.kind.startsWith('delete')) && <div className="sync-warn">Le eliminazioni sono definitive.</div>}
          {error && <div className="error pre">{error}</div>}
          <div className="actions">
            {busy && <span className="dim sync-busy">{busy}</span>}
            <button type="button" onClick={() => setActions(null)} disabled={!!busy}>
              Indietro
            </button>
            <button type="button" onClick={onClose} disabled={!!busy}>
              Annulla
            </button>
            <button type="button" className={`primary ${chosen.some((a) => a.kind.startsWith('delete')) ? 'danger' : ''}`} disabled={!!busy || !chosen.length} onClick={() => void runExecute()}>
              Sincronizza ({chosen.length})
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
