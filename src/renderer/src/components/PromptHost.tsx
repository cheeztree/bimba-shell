import { useEffect, useState } from 'react'
import type { ConflictChoice, PromptAnswer, PromptRequest } from '@shared/ipc'
import { formatDate, formatSize } from '../lib/format'

/** Shows prompts coming from the main process one at a time (host keys, passwords, 2FA). */
export function PromptHost(): React.JSX.Element | null {
  const [queue, setQueue] = useState<PromptRequest[]>([])

  useEffect(() => window.workbench.on('prompt:request', (req) => setQueue((q) => [...q, req])), [])

  const current = queue[0]
  if (!current) return null

  const answer = (a: PromptAnswer): void => {
    void window.workbench.invoke('prompt:respond', current.id, a)
    setQueue((q) => q.slice(1))
  }

  return <PromptDialog key={current.id} req={current} onAnswer={answer} />
}

function PromptDialog({ req, onAnswer }: { req: PromptRequest; onAnswer: (a: PromptAnswer) => void }): React.JSX.Element {
  const [values, setValues] = useState<string[]>(() => (req.kind === 'keyboard-interactive' ? req.prompts.map(() => '') : ['']))
  const set = (i: number, v: string): void => setValues((vs) => vs.map((x, j) => (j === i ? v : x)))

  const onKey = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') onAnswer(null)
  }

  if (req.kind === 'hostkey-new') {
    return (
      <div className="modal-backdrop" onKeyDown={onKey}>
        <div className="modal">
          <h2>Host sconosciuto</h2>
          <p>
            È la prima connessione a <b>{req.key.host}:{req.key.port}</b>. Verifica che l'impronta della chiave corrisponda a
            quella del server:
          </p>
          <code className="fingerprint">
            {req.key.keyType} {req.key.fingerprint}
          </code>
          <div className="actions">
            <button onClick={() => onAnswer({ kind: 'confirm', accept: false })}>Annulla</button>
            <button className="primary" autoFocus onClick={() => onAnswer({ kind: 'confirm', accept: true })}>
              Accetta e salva
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (req.kind === 'hostkey-changed') {
    return (
      <div className="modal-backdrop">
        <div className="modal danger">
          <h2>⚠ La chiave dell'host è CAMBIATA</h2>
          <p>
            La chiave di <b>{req.key.host}:{req.key.port}</b> non corrisponde a quella salvata. Potrebbe essere un attacco
            man-in-the-middle, oppure il server è stato reinstallato. <b>La connessione è stata bloccata.</b>
          </p>
          <p>Salvata:</p>
          <code className="fingerprint">
            {req.knownKeyType} {req.knownFingerprint}
          </code>
          <p>Ricevuta:</p>
          <code className="fingerprint">
            {req.key.keyType} {req.key.fingerprint}
          </code>
          <p>
            <small>Se il cambio è legittimo, rimuovi la chiave salvata dalla gestione degli host noti e riconnettiti.</small>
          </p>
          <div className="actions">
            <button className="primary" autoFocus onClick={() => onAnswer({ kind: 'confirm', accept: false })}>
              Chiudi
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (req.kind === 'conflict') return <ConflictDialog req={req} onAnswer={onAnswer} />

  if (req.kind === 'edit-conflict') {
    return (
      <div className="modal-backdrop" onKeyDown={onKey}>
        <div className="modal" role="dialog" aria-label="File cambiato sul server">
          <h2>Il file è cambiato sul server</h2>
          <p>
            Mentre lo modificavi, <b>{req.name}</b> è stato cambiato sul server da qualcun altro ({req.host}:{req.remotePath}).
          </p>
          <div className="conflict-grid">
            <span />
            <span className="dim">Ultima versione caricata o aperta</span>
            <span className="dim">Sul server ora</span>
            <span className="dim">Modificato</span>
            <span>{formatDate(req.known.mtime)}</span>
            <span className="newer">{formatDate(req.remote.mtime)}</span>
            <span className="dim">Dimensione</span>
            <span>{formatSize(req.known.size)}</span>
            <span>{formatSize(req.remote.size)}</span>
          </div>
          <p>Caricando la tua versione, le modifiche fatte sul server andranno perse.</p>
          <div className="actions">
            <button onClick={() => onAnswer({ kind: 'confirm', accept: false })}>Non caricare</button>
            <button className="primary danger" autoFocus onClick={() => onAnswer({ kind: 'confirm', accept: true })}>
              Sovrascrivi sul server
            </button>
          </div>
        </div>
      </div>
    )
  }

  const title =
    req.kind === 'password'
      ? `Password per ${req.username}@${req.host}`
      : req.kind === 'passphrase'
        ? 'Passphrase della chiave'
        : req.name || `Autenticazione ${req.host}`
  const fields =
    req.kind === 'keyboard-interactive'
      ? req.prompts
      : [{ prompt: req.kind === 'password' ? 'Password' : req.keyPath, echo: false }]

  return (
    <div className="modal-backdrop" onKeyDown={onKey}>
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault()
          onAnswer(req.kind === 'keyboard-interactive' ? { kind: 'responses', values } : { kind: 'text', value: values[0] })
        }}
      >
        <h2>{title}</h2>
        {req.kind === 'keyboard-interactive' && req.instructions && <p>{req.instructions}</p>}
        {fields.map((f, i) => (
          <label key={i}>
            {f.prompt}
            <input
              autoFocus={i === 0}
              type={f.echo ? 'text' : 'password'}
              autoComplete="off"
              value={values[i]}
              onChange={(e) => set(i, e.target.value)}
            />
          </label>
        ))}
        <div className="actions">
          <button type="button" onClick={() => onAnswer(null)}>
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

type ConflictReq = Extract<PromptRequest, { kind: 'conflict' }>

/** "Il file esiste già": overwrite / overwrite if newer / skip / rename, optionally for all conflicts. */
function ConflictDialog({ req, onAnswer }: { req: ConflictReq; onAnswer: (a: PromptAnswer) => void }): React.JSX.Element {
  const [all, setAll] = useState(false)
  const pick = (action: ConflictChoice): void => onAnswer({ kind: 'conflict', action, applyToAll: all })
  const folder = req.target.path.slice(0, Math.max(req.target.path.lastIndexOf('/'), req.target.path.lastIndexOf('\\')) + 1) || req.target.path
  const newer = req.source.mtime > req.target.mtime + 2000 ? 'source' : req.target.mtime > req.source.mtime + 2000 ? 'target' : null
  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onAnswer(null)}>
      <div className="modal conflict" role="dialog" aria-label="Il file esiste già">
        <h2>{req.target.dir ? 'La cartella esiste già' : 'Il file esiste già'}</h2>
        <p>
          Nella cartella <b>{folder}</b> c'è già {req.target.dir ? 'una cartella' : 'un file'} chiamato <b>{req.name}</b>.
        </p>
        <div className="conflict-grid">
          <span />
          <span className="dim">Nuovo ({req.sourceLabel})</span>
          <span className="dim">Esistente ({req.targetLabel})</span>
          <span className="dim">Dimensione</span>
          <span>{req.source.dir ? '—' : formatSize(req.source.size)}</span>
          <span>{req.target.dir ? '—' : formatSize(req.target.size)}</span>
          <span className="dim">Modificato</span>
          <span className={newer === 'source' ? 'newer' : ''}>
            {formatDate(req.source.mtime)}
            {newer === 'source' && ' · più recente'}
          </span>
          <span className={newer === 'target' ? 'newer' : ''}>
            {formatDate(req.target.mtime)}
            {newer === 'target' && ' · più recente'}
          </span>
        </div>
        <div className="conflict-actions">
          <button className="primary" autoFocus onClick={() => pick('overwrite')}>
            Sovrascrivi
          </button>
          <button onClick={() => pick('newer')}>Sovrascrivi se più recente</button>
          <button onClick={() => pick('skip')}>Salta</button>
          <button onClick={() => pick('rename')}>Rinomina</button>
        </div>
        <label className="check">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          Applica a tutti i conflitti di questa operazione
        </label>
        <div className="actions">
          <button onClick={() => onAnswer(null)}>Annulla operazione</button>
        </div>
      </div>
    </div>
  )
}
