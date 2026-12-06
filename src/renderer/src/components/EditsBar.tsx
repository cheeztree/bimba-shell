import { useEffect, useState } from 'react'
import type { EditedFile } from '@shared/ipc'
import { startEditSync, useEdits } from '../state/edits'
import { updateSettings, useSettings } from '../state/settings'

const act = (id: string, action: 'upload' | 'reopen' | 'stop' | 'reveal'): void =>
  void window.workbench.invoke('edit:action', id, action).catch(() => undefined)

function stateLabel(f: EditedFile): string {
  if (f.state === 'opening') return 'Apertura…'
  if (f.state === 'uploading') return 'Caricamento…'
  if (f.state === 'error') return 'Errore'
  if (f.state === 'closed') return f.pending ? 'Sessione chiusa · non caricato' : 'Sessione chiusa'
  if (f.lastUpload) {
    const t = new Date(f.lastUpload).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    return `Caricato alle ${t}${f.uploads > 1 ? ` (${f.uploads}×)` : ''}`
  }
  return 'In attesa di salvataggio'
}

/** Files open in the external editor, above the transfer queue; hidden when there are none. */
export function EditsBar(): React.JSX.Element | null {
  const files = useEdits()
  const { editor } = useSettings()
  const [open, setOpen] = useState(true)
  useEffect(() => startEditSync(), [])
  if (!files.length) return null

  const chooseEditor = async (): Promise<void> => {
    const p = await window.workbench.invoke('dialog:openFile', "Scegli l'editor esterno (.exe)")
    if (p) updateSettings((s) => ({ ...s, editor: { path: p } }))
  }
  const editorName = editor.path ? editor.path.slice(Math.max(editor.path.lastIndexOf('\\'), editor.path.lastIndexOf('/')) + 1) : 'predefinito di Windows'
  const errors = files.filter((f) => f.state === 'error' || (f.state === 'closed' && f.pending)).length

  return (
    <div className="edits" role="region" aria-label="File in modifica">
      <div className="edits-head">
        <button className="queue-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className="queue-title">In modifica</span>
          <span className="queue-summary">
            {files.length} {files.length === 1 ? 'file' : 'file'}
            {errors ? ` · ${errors} da caricare` : ''}
          </span>
        </button>
        <span className="spacer" />
        <span className="dim edits-editor" title={editor.path || 'Il programma associato al tipo di file (Blocco note per file senza estensione o eseguibili)'}>
          Editor: {editorName}
        </span>
        <button className="link" onClick={() => void chooseEditor()}>
          Cambia…
        </button>
        {editor.path && (
          <button className="link" onClick={() => updateSettings((s) => ({ ...s, editor: { path: '' } }))}>
            Usa predefinito
          </button>
        )}
      </div>
      {open &&
        files.map((f) => (
          <div key={f.id} className={`edits-row st-${f.state}`} data-edit={f.remotePath}>
            <span className="edits-name" title={f.localPath}>
              {f.pending && f.state !== 'uploading' ? '● ' : ''}
              {f.name}
            </span>
            <span className="dim edits-where" title={`${f.host}:${f.remotePath}`}>
              {f.host}:{f.remotePath}
            </span>
            <span className="edits-state" title={f.error ?? ''}>
              {stateLabel(f)}
              {f.error && <span className="edits-error"> — {f.error}</span>}
            </span>
            <span className="queue-actions">
              {f.state !== 'closed' && (
                <>
                  <button className="icon" title="Apri di nuovo nell'editor" aria-label="Apri nell'editor" onClick={() => act(f.id, 'reopen')}>
                    ✎
                  </button>
                  <button className="icon" title="Carica ora sul server" aria-label="Carica ora" onClick={() => act(f.id, 'upload')}>
                    ⤒
                  </button>
                </>
              )}
              <button className="icon" title="Mostra la copia locale in Esplora file" aria-label="Mostra copia locale" onClick={() => act(f.id, 'reveal')}>
                📁
              </button>
              <button
                className="icon"
                title={f.pending ? 'Smetti di seguire (le modifiche non caricate andranno perse)' : 'Smetti di seguire'}
                aria-label="Smetti di seguire"
                onClick={() => {
                  if (f.pending && !confirm(`"${f.name}" ha modifiche non caricate sul server. Smettere di seguirlo ed eliminare la copia locale?`)) return
                  act(f.id, 'stop')
                }}
              >
                ✕
              </button>
            </span>
          </div>
        ))}
    </div>
  )
}
