import { useEffect, useState } from 'react'
import { RESERVED_SHORTCUTS, shortcutOf, type Macro, type MacroInput } from '@shared/macros'
import { ContextMenu, type MenuItem } from '../ContextMenu'
import { ConfirmDialog } from '../files/FileDialogs'
import { cleanIpcError } from '../../state/library'
import { useSettings } from '../../state/settings'
import {
  deleteMacro,
  hasTerminal,
  loadMacros,
  moveMacro,
  playMacro,
  saveMacro,
  startRecording,
  stopPlaying,
  useMacros
} from '../../state/macros'

interface Props {
  header: React.ReactNode
}

/** Sidebar tab "Macro": list, play in the active terminal, record, edit. */
export function MacroPanel({ header }: Props): React.JSX.Element {
  const { layout } = useSettings()
  const { macros, recording, playing, activeSession } = useMacros()
  const [sel, setSel] = useState<string | null>(null)
  const [editing, setEditing] = useState<MacroInput | null>(null)
  const [deleting, setDeleting] = useState<Macro | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => loadMacros(), [])

  const canPlay = hasTerminal(activeSession)
  const play = (m: Macro): void => {
    setError(null)
    if (!activeSession || !canPlay) return setError('Apri una sessione: la macro viene scritta nel terminale della tab attiva.')
    void playMacro(m, activeSession).catch((e) => setError(cleanIpcError(e)))
  }
  const record = (): void => {
    setError(null)
    if (!activeSession || !canPlay) return setError('Apri una sessione: la registrazione cattura quello che scrivi nel suo terminale.')
    startRecording(activeSession)
  }

  const items = (m: Macro): MenuItem[] => {
    const i = macros.indexOf(m)
    return [
      { label: 'Esegui nel terminale attivo', shortcut: m.shortcut, disabled: !canPlay, onClick: () => play(m) },
      { separator: true },
      { label: 'Modifica…', shortcut: 'F2', onClick: () => setEditing(m) },
      { label: 'Duplica', onClick: () => setEditing({ name: `${m.name} (copia)`, text: m.text }) },
      { label: 'Sposta su', disabled: i <= 0, onClick: () => void moveMacro(m.id, -1) },
      { label: 'Sposta giù', disabled: i >= macros.length - 1, onClick: () => void moveMacro(m.id, 1) },
      { separator: true },
      { label: 'Elimina', shortcut: 'Canc', onClick: () => setDeleting(m) }
    ]
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    const i = macros.findIndex((m) => m.id === sel)
    const m = macros[i]
    if (e.key === 'ArrowDown') setSel(macros[Math.min(macros.length - 1, i + 1)]?.id ?? null)
    else if (e.key === 'ArrowUp') setSel(macros[Math.max(0, i - 1)]?.id ?? null)
    else if (e.key === 'Enter' && m) play(m)
    else if (e.key === 'F2' && m) setEditing(m)
    else if ((e.key === 'Delete' || e.key === 'F8') && m) setDeleting(m)
    else return
    e.preventDefault()
  }

  return (
    <aside className="sidebar" style={{ width: layout.sidebarWidth }} aria-label="Macro">
      {header}
      <div className="sb-tree mc-list" tabIndex={0} onKeyDown={onKeyDown} role="listbox" aria-label="Macro salvate">
        {macros.map((m) => (
          <div
            key={m.id}
            className={`sb-row mc-row ${sel === m.id ? 'sel' : ''} ${playing?.macroId === m.id ? 'playing' : ''}`}
            role="option"
            aria-selected={sel === m.id}
            data-macro={m.name}
            title={m.text.length > 300 ? m.text.slice(0, 300) + '…' : m.text}
            onMouseDown={() => setSel(m.id)}
            onDoubleClick={() => play(m)}
            onContextMenu={(e) => {
              e.preventDefault()
              setSel(m.id)
              setMenu({ x: e.clientX, y: e.clientY, items: items(m) })
            }}
          >
            <button
              className="icon mc-play"
              aria-label={`Esegui ${m.name}`}
              title={canPlay ? 'Esegui nel terminale attivo' : 'Apri una sessione per eseguire la macro'}
              onClick={(e) => {
                e.stopPropagation()
                if (playing?.macroId === m.id) stopPlaying()
                else play(m)
              }}
            >
              {playing?.macroId === m.id ? '■' : '▶'}
            </button>
            <span className="sb-name">{m.name}</span>
            {m.shortcut && <span className="sb-meta mc-key">{m.shortcut}</span>}
          </div>
        ))}
        {!macros.length && (
          <div className="sb-empty">
            Nessuna macro. Registra quello che scrivi in un terminale e rieseguilo con un clic o una scorciatoia.
          </div>
        )}
      </div>
      {error && (
        <div className="sb-error">
          <span>{error}</span>
          <button className="icon" aria-label="Chiudi" onClick={() => setError(null)}>
            ×
          </button>
        </div>
      )}
      <div className="sb-foot">
        <button className="primary" disabled={!!recording} onClick={record} title="Registra i tasti premuti nel terminale della tab attiva">
          ● Registra macro
        </button>
        <button onClick={() => setEditing({ name: '', text: '' })}>+ Nuova macro</button>
      </div>

      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {editing && (
        <MacroEditor
          initial={editing}
          onCancel={() => setEditing(null)}
          onSave={async (m) => {
            const id = await saveMacro(m)
            setSel(id)
            setEditing(null)
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="Elimina macro"
          message={`Eliminare la macro "${deleting.name}"?`}
          confirmLabel="Elimina"
          danger
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            void deleteMacro(deleting.id)
            setDeleting(null)
          }}
        />
      )}
    </aside>
  )
}

/** Shortcuts must not take keys the shell needs (Ctrl+C, Ctrl+R…): Alt, Ctrl+Shift or a function key. */
function shortcutProblem(s: string): string | null {
  if (RESERVED_SHORTCUTS.has(s)) return `${s} è già usata dal terminale`
  const parts = s.split('+')
  const key = parts.at(-1)!
  const fkey = /^F\d+$/.test(key)
  if (!fkey && !parts.includes('Alt') && !(parts.includes('Ctrl') && parts.includes('Shift'))) {
    return `${s} serve alla shell: usa una combinazione con Alt o Ctrl+Shift, oppure un tasto funzione`
  }
  return null
}

export function MacroEditor({
  initial,
  onSave,
  onCancel
}: {
  initial: MacroInput
  onSave: (m: MacroInput) => Promise<void>
  onCancel: () => void
}): React.JSX.Element {
  const [name, setName] = useState(initial.name)
  const [text, setText] = useState(initial.text)
  const [shortcut, setShortcut] = useState(initial.shortcut ?? '')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const problem = shortcut ? shortcutProblem(shortcut) : null
    if (problem) return setError(problem)
    if (!text) return setError('La macro è vuota')
    setBusy(true)
    try {
      await onSave({ id: initial.id, name, text, shortcut: shortcut || undefined })
    } catch (err) {
      setError(cleanIpcError(err))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onCancel()}>
      <form className="modal macro-editor" onSubmit={(e) => void submit(e)} aria-label="Macro">
        <h2>{initial.id ? 'Modifica macro' : 'Nuova macro'}</h2>
        <label>
          Nome
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="es. Riavvia nginx" />
        </label>
        <label>
          Tasti
          <textarea
            className="macro-text"
            value={text}
            spellCheck={false}
            rows={8}
            onChange={(e) => setText(e.target.value)}
            placeholder={'sudo systemctl restart nginx\n{wait 2000}systemctl status nginx --no-pager\n'}
          />
        </label>
        <small className="dim">
          Ogni a capo è Invio. Tasti speciali: {'{Tab} {Esc} {Up} {Down} {Left} {Right} {Home} {End} {Del} {Backspace} {F1}…{F12} {Ctrl+C}'}; pausa:{' '}
          {'{wait 1500}'} (ms); graffa: {'{{'}.
        </small>
        <label>
          Scorciatoia (nel terminale)
          <span className="macro-shortcut">
            <input
              readOnly
              value={shortcut}
              placeholder="Premi una combinazione, es. Ctrl+Alt+1"
              onKeyDown={(e) => {
                if (e.key === 'Tab' || e.key === 'Escape' || e.key === 'Enter') return
                e.preventDefault()
                if (e.key === 'Backspace' || e.key === 'Delete') return setShortcut('')
                const s = shortcutOf(e)
                if (s) {
                  setShortcut(s)
                  setError(shortcutProblem(s))
                }
              }}
            />
            {shortcut && (
              <button type="button" onClick={() => setShortcut('')}>
                Nessuna
              </button>
            )}
          </span>
        </label>
        <small className="dim">Le macro sono salvate in chiaro in macros.json: non registrare password.</small>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={onCancel}>
            Annulla
          </button>
          <button type="submit" className="primary" disabled={busy || !name.trim()}>
            Salva
          </button>
        </div>
      </form>
    </div>
  )
}
