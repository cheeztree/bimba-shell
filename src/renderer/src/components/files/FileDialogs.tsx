import { useState } from 'react'
import type { FileEntry, FsRef } from '@shared/ipc'
import { formatDate, formatSize, isDirLike, permString, typeLabel } from '../../lib/format'

interface ConfirmProps {
  title: string
  message: React.ReactNode
  confirmLabel: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({ title, message, confirmLabel, danger, onConfirm, onCancel }: ConfirmProps): React.JSX.Element {
  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onCancel()}>
      <div className={`modal ${danger ? 'danger' : ''}`}>
        <h2>{title}</h2>
        <div>{message}</div>
        <div className="actions">
          <button onClick={onCancel}>Annulla</button>
          <button className="primary" autoFocus onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

interface PromptProps {
  title: string
  label: string
  initial: string
  validate: (v: string) => string | null
  onSubmit: (v: string) => void
  onCancel: () => void
}

export function TextPromptDialog({ title, label, initial, validate, onSubmit, onCancel }: PromptProps): React.JSX.Element {
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onCancel()}>
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault()
          const err = validate(value)
          if (err) setError(err)
          else onSubmit(value.trim())
        }}
      >
        <h2>{title}</h2>
        <label>
          {label}
          <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} onFocus={(e) => e.target.select()} />
        </label>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={onCancel}>
            Annulla
          </button>
          <button type="submit" className="primary">
            OK
          </button>
        </div>
      </form>
    </div>
  )
}

interface PropsProps {
  fsRef: FsRef
  entries: FileEntry[]
  onApply: (mode: number, recursive: boolean) => void
  onClose: () => void
}

const BITS = [
  { label: 'Proprietario', shift: 6 },
  { label: 'Gruppo', shift: 3 },
  { label: 'Altri', shift: 0 }
]

/** Properties + chmod (WinSCP-style rwx grid with octal field). */
export function PropertiesDialog({ fsRef, entries, onApply, onClose }: PropsProps): React.JSX.Element {
  const first = entries[0]
  const [mode, setMode] = useState<number>(first.mode ?? 0o644)
  const [octal, setOctal] = useState((first.mode ?? 0o644).toString(8).padStart(4, '0'))
  const [recursive, setRecursive] = useState(false)
  const canChmod = fsRef.kind === 'remote' && first.mode !== undefined
  const anyDir = entries.some(isDirLike)
  const totalSize = entries.filter((e) => !isDirLike(e)).reduce((a, e) => a + e.size, 0)

  const setBits = (m: number): void => {
    setMode(m)
    setOctal(m.toString(8).padStart(4, '0'))
  }

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault()
          if (canChmod) onApply(mode, recursive)
          else onClose()
        }}
      >
        <h2>Proprietà {entries.length > 1 ? `(${entries.length} elementi)` : ''}</h2>
        <div className="props-grid">
          {entries.length === 1 ? (
            <>
              <span>Nome</span>
              <b className="selectable">{first.name}</b>
              <span>Percorso</span>
              <code className="selectable">{first.path}</code>
              <span>Tipo</span>
              <span>{typeLabel(first)}</span>
              {first.linkTarget && (
                <>
                  <span>Destinazione</span>
                  <code className="selectable">{first.linkTarget}</code>
                </>
              )}
              {!isDirLike(first) && (
                <>
                  <span>Dimensione</span>
                  <span>
                    {formatSize(first.size)} ({first.size.toLocaleString('it-IT')} byte)
                  </span>
                </>
              )}
              <span>Modificato</span>
              <span>{formatDate(first.mtime)}</span>
              {first.owner && (
                <>
                  <span>Proprietario</span>
                  <span>
                    {first.owner}:{first.group}
                  </span>
                </>
              )}
            </>
          ) : (
            <>
              <span>Selezione</span>
              <span>{entries.length} elementi</span>
              <span>Dimensione file</span>
              <span>{formatSize(totalSize)}</span>
            </>
          )}
        </div>
        {canChmod && (
          <fieldset className="perm-box">
            <legend>Permessi {permString({ type: first.type, mode })}</legend>
            <div className="perm-grid">
              <span />
              <span>Lettura</span>
              <span>Scrittura</span>
              <span>Esecuzione</span>
              {BITS.map((b) => (
                <PermRow key={b.label} label={b.label} shift={b.shift} mode={mode} onChange={setBits} />
              ))}
            </div>
            <label className="inline">
              Ottale
              <input
                className="octal"
                value={octal}
                onChange={(e) => {
                  const v = e.target.value.replace(/[^0-7]/g, '').slice(0, 4)
                  setOctal(v)
                  if (v) setMode(parseInt(v, 8))
                }}
              />
            </label>
            {anyDir && (
              <label className="inline check">
                <input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} />
                Applica anche a sottocartelle e file
              </label>
            )}
          </fieldset>
        )}
        <div className="actions">
          <button type="button" onClick={onClose}>
            {canChmod ? 'Annulla' : 'Chiudi'}
          </button>
          {canChmod && (
            <button type="submit" className="primary">
              Applica
            </button>
          )}
        </div>
      </form>
    </div>
  )
}

function PermRow({ label, shift, mode, onChange }: { label: string; shift: number; mode: number; onChange: (m: number) => void }): React.JSX.Element {
  return (
    <>
      <span>{label}</span>
      {[4, 2, 1].map((bit) => {
        const mask = bit << shift
        return (
          <input
            key={bit}
            type="checkbox"
            aria-label={`${label} ${bit === 4 ? 'lettura' : bit === 2 ? 'scrittura' : 'esecuzione'}`}
            checked={(mode & mask) !== 0}
            onChange={(e) => onChange(e.target.checked ? mode | mask : mode & ~mask)}
          />
        )
      })}
    </>
  )
}
