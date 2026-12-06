import { useEffect, useState } from 'react'
import type { ImportCandidate, SavedState } from '@shared/ipc'
import { cleanIpcError } from '../../state/library'

const SOURCE: Record<ImportCandidate['source'], { title: string; folder: string }> = {
  'ssh-config': { title: 'OpenSSH (~/.ssh/config)', folder: 'Importate/ssh config' },
  putty: { title: 'PuTTY', folder: 'Importate/PuTTY' }
}

const authLabel = (c: ImportCandidate): string =>
  c.auth.type === 'key' ? `chiave ${c.auth.privateKeyPath.split(/[\\/]/).pop()}` : c.auth.type === 'agent' ? 'agent' : 'password'

export function ImportDialog({ onClose, onDone }: { onClose: () => void; onDone: (state: SavedState, count: number) => void }): React.JSX.Element {
  const [items, setItems] = useState<ImportCandidate[] | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    window.workbench.invoke('import:scan').then(
      (found) => {
        setItems(found)
        setPicked(new Set(found.map((c, i) => (c.exists ? -1 : i)).filter((i) => i >= 0)))
      },
      (err) => setError(cleanIpcError(err))
    )
  }, [])

  const toggle = (i: number): void =>
    setPicked((s) => {
      const n = new Set(s)
      if (n.has(i)) n.delete(i)
      else n.add(i)
      return n
    })

  const apply = async (): Promise<void> => {
    if (!items) return
    setBusy(true)
    try {
      const chosen = items.filter((_, i) => picked.has(i))
      onDone(await window.workbench.invoke('import:apply', chosen), chosen.length)
    } catch (err) {
      setError(cleanIpcError(err))
      setBusy(false)
    }
  }

  const groups = (['ssh-config', 'putty'] as const).map((src) => ({
    src,
    rows: (items ?? []).map((c, i) => ({ c, i })).filter((x) => x.c.source === src)
  }))

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div className="modal import-dialog">
        <h2>Importa sessioni</h2>
        {!items && !error && <p className="dim">Ricerca in ~/.ssh/config e nelle sessioni di PuTTY…</p>}
        {items && items.length === 0 && <p>Non ho trovato sessioni da importare: né ~/.ssh/config né sessioni SSH di PuTTY.</p>}
        {groups
          .filter((g) => g.rows.length)
          .map((g) => (
            <div key={g.src} className="import-group">
              <div className="import-group-head">
                <b>{SOURCE[g.src].title}</b>
                <span className="dim"> → cartella "{SOURCE[g.src].folder}"</span>
              </div>
              {g.rows.map(({ c, i }) => (
                <label key={i} className={`check import-row ${c.exists ? 'dim' : ''}`} title={c.exists ? 'Esiste già una sessione con questo utente, host e porta' : undefined}>
                  <input type="checkbox" checked={picked.has(i)} disabled={c.exists} onChange={() => toggle(i)} />
                  <span className="import-name">{c.name}</span>
                  <span className="dim import-meta">
                    {c.username ? `${c.username}@` : ''}
                    {c.host}
                    {c.port !== 22 ? `:${c.port}` : ''} · {authLabel(c)}
                    {c.exists ? ' · già presente' : ''}
                  </span>
                </label>
              ))}
            </div>
          ))}
        {error && <div className="error">{error}</div>}
        <p className="dim small">Le password non vengono importate: si inseriscono alla prima connessione o modificando la sessione.</p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            Annulla
          </button>
          <button type="button" className="primary" disabled={busy || picked.size === 0} onClick={() => void apply()}>
            Importa{picked.size ? ` (${picked.size})` : ''}
          </button>
        </div>
      </div>
    </div>
  )
}
