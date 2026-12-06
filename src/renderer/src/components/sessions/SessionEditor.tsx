import { useState } from 'react'
import type { SavedAuth, SavedSession, SavedState, SecretUpdate } from '@shared/ipc'
import { cleanIpcError } from '../../state/library'
import { ensureVault } from './VaultDialogs'
import { validX11Display, X11Field } from './X11Field'

interface Props {
  /** Session to edit; absent = new session. */
  initial?: SavedSession
  defaultFolder?: string
  folders: string[]
  onClose: () => void
  /** After a successful save; `connect` = the user chose "Salva e connetti". */
  onSaved: (state: SavedState, id: string, connect: boolean) => void
}

type AuthKind = SavedAuth['type']

export function SessionEditor({ initial, defaultFolder, folders, onClose, onSaved }: Props): React.JSX.Element {
  const [name, setName] = useState(initial?.name ?? '')
  const [folder, setFolder] = useState(initial?.folder ?? defaultFolder ?? '')
  const [host, setHost] = useState(initial?.host ?? '')
  const [port, setPort] = useState(String(initial?.port ?? 22))
  const [username, setUsername] = useState(initial?.username ?? '')
  const [authKind, setAuthKind] = useState<AuthKind>(initial?.auth.type ?? 'password')
  const [keyPath, setKeyPath] = useState(initial?.auth.type === 'key' ? initial.auth.privateKeyPath : '')
  const [agent, setAgent] = useState<'auto' | 'openssh' | 'pageant'>(initial?.auth.type === 'agent' ? (initial.auth.agent ?? 'auto') : 'auto')
  const [secret, setSecret] = useState('')
  const [forget, setForget] = useState(false)
  const [x11, setX11] = useState<string | null>(initial?.x11 ?? null)
  const [tmux, setTmux] = useState(initial?.tmux === true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hasSecret = !!initial?.hasSecret && initial.auth.type === authKind
  const takesSecret = authKind === 'password' || authKind === 'key'

  const save = async (connect: boolean): Promise<void> => {
    setError(null)
    // "user@host:port" in the host field fills the other fields.
    let h = host.trim()
    let u = username.trim()
    let p = Number(port) || 22
    const m = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(h)
    if (m) {
      if (m[1]) u = m[1]
      h = m[2].replace(/^\[|\]$/g, '')
      if (m[3]) p = Number(m[3])
    }
    const auth: SavedAuth =
      authKind === 'key' ? { type: 'key', privateKeyPath: keyPath } : authKind === 'agent' ? { type: 'agent', agent } : { type: authKind }
    if (x11 !== null && !validX11Display(x11)) return setError('Display X11 non valido (esempio: localhost:0)')
    const update: SecretUpdate = !takesSecret ? { kind: 'clear' } : secret ? { kind: 'set', value: secret } : forget ? { kind: 'clear' } : { kind: 'keep' }
    if (update.kind === 'set') {
      const ok = await ensureVault('Per salvare la password della sessione serve la master password.')
      if (!ok) {
        setError('Password non salvata: serve la master password. Lascia il campo vuoto per salvare la sessione senza password.')
        return
      }
    }
    setBusy(true)
    try {
      const { state, id } = await window.workbench.invoke(
        'saved:save',
        { id: initial?.id, name, folder, host: h, port: p, username: u, auth, keepaliveInterval: initial?.keepaliveInterval, ...(x11 !== null ? { x11: x11.trim() } : {}), ...(tmux ? { tmux: true } : {}) },
        update
      )
      onSaved(state, id, connect)
    } catch (err) {
      setError(cleanIpcError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <form
        className="modal session-editor"
        onSubmit={(e) => {
          e.preventDefault()
          void save(false)
        }}
      >
        <h2>{initial ? 'Modifica sessione' : 'Nuova sessione'}</h2>
        <div className="row">
          <label className="grow">
            Nome
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={username && host ? `${username}@${host}` : 'Es. prod-web-01'} />
          </label>
          <label className="grow">
            Cartella
            <input list="sessions-folders" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="(nessuna)" />
            <datalist id="sessions-folders">
              {folders.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </label>
        </div>
        <div className="row">
          <label className="grow">
            Host
            <input required value={host} onChange={(e) => setHost(e.target.value)} placeholder="server.example.com" />
          </label>
          <label className="port">
            Porta
            <input value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} />
          </label>
        </div>
        <label>
          Utente
          <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="root" />
        </label>
        <label>
          Autenticazione
          <select value={authKind} onChange={(e) => setAuthKind(e.target.value as AuthKind)}>
            <option value="password">Password</option>
            <option value="key">Chiave privata</option>
            <option value="agent">Agent (OpenSSH / Pageant)</option>
            <option value="keyboard-interactive">Keyboard-interactive (2FA)</option>
          </select>
        </label>
        {authKind === 'key' && (
          <label>
            File chiave privata
            <div className="row">
              <input className="grow" required value={keyPath} onChange={(e) => setKeyPath(e.target.value)} />
              <button
                type="button"
                onClick={async () => {
                  const p = await window.workbench.invoke('dialog:openFile', 'Scegli la chiave privata')
                  if (p) setKeyPath(p)
                }}
              >
                Sfoglia…
              </button>
            </div>
          </label>
        )}
        {authKind === 'agent' && (
          <label>
            Agent
            <select value={agent} onChange={(e) => setAgent(e.target.value as typeof agent)}>
              <option value="auto">Automatico</option>
              <option value="openssh">OpenSSH agent (named pipe)</option>
              <option value="pageant">Pageant</option>
            </select>
          </label>
        )}
        {takesSecret && (
          <label>
            {authKind === 'password' ? 'Password' : 'Passphrase della chiave'}{' '}
            <small>{hasSecret ? '(salvata: lascia vuoto per non cambiarla)' : '(vuota = chiedi alla connessione; cifrata con la master password)'}</small>
            <input
              type="password"
              value={secret}
              disabled={forget}
              autoComplete="new-password"
              placeholder={hasSecret ? '••••••••' : ''}
              onChange={(e) => setSecret(e.target.value)}
            />
          </label>
        )}
        {takesSecret && hasSecret && (
          <label className="check">
            <input type="checkbox" checked={forget} onChange={(e) => setForget(e.target.checked)} />
            Dimentica la {authKind === 'password' ? 'password' : 'passphrase'} salvata
          </label>
        )}
        <X11Field display={x11} onChange={setX11} />
        <label className="check" title="Serve tmux installato sul server">
          <input type="checkbox" checked={tmux} onChange={(e) => setTmux(e.target.checked)} />
          Mantieni la sessione sul server (tmux)
        </label>
        {tmux && (
          <p className="hint tmux-hint">
            Il terminale gira dentro tmux: chiudendo la scheda o il programma i comandi continuano sul server, e alla
            riconnessione ritrovi la stessa schermata. Per chiudere davvero la sessione scrivi <code>exit</code>.
          </p>
        )}
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={onClose}>
            Annulla
          </button>
          <button type="submit" disabled={busy || !host.trim()}>
            Salva
          </button>
          <button type="button" className="primary" disabled={busy || !host.trim()} onClick={() => void save(true)}>
            Salva e connetti
          </button>
        </div>
      </form>
    </div>
  )
}
