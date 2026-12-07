import { useState } from 'react'
import { validX11Display, X11Field } from './sessions/X11Field'
import type { AuthConfig, ConnectOptions } from '@shared/ipc'

interface Props {
  busy: boolean
  error: string | null
  onConnect: (opts: ConnectOptions) => void
  onCancel?: () => void
}

type AuthKind = AuthConfig['type']

export function ConnectDialog({ busy, error, onConnect, onCancel }: Props): React.JSX.Element {
  const [host, setHost] = useState('')
  const [port, setPort] = useState('22')
  const [username, setUsername] = useState('')
  const [authKind, setAuthKind] = useState<AuthKind>('password')
  const [password, setPassword] = useState('')
  const [keyPath, setKeyPath] = useState('')
  const [agent, setAgent] = useState<'auto' | 'openssh' | 'pageant'>('auto')
  const [x11, setX11] = useState<string | null>(null)

  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    // "user@host:port" in the host field is accepted as a shortcut.
    let h = host.trim()
    let u = username.trim()
    let p = Number(port) || 22
    const m = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(h)
    if (m) {
      if (m[1]) u = m[1]
      h = m[2].replace(/^\[|\]$/g, '')
      if (m[3]) p = Number(m[3])
    }
    let auth: AuthConfig
    switch (authKind) {
      case 'password':
        auth = { type: 'password', password: password || undefined }
        break
      case 'key':
        auth = { type: 'key', privateKeyPath: keyPath }
        break
      case 'agent':
        auth = { type: 'agent', agent }
        break
      default:
        auth = { type: 'keyboard-interactive' }
    }
    if (x11 !== null && !validX11Display(x11)) return
    onConnect({ host: h, port: p, username: u, auth, ...(x11 !== null ? { x11: x11.trim() } : {}) })
  }

  return (
    <div className="modal-backdrop">
      <form className="modal" onSubmit={submit} onKeyDown={(e) => e.key === 'Escape' && onCancel?.()}>
        <h2>Nuova connessione SSH</h2>
        <div className="row">
          <label className="grow">
            Host
            <input autoFocus required value={host} onChange={(e) => setHost(e.target.value)} placeholder="server.example.com" />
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
        {authKind === 'password' && (
          <label>
            Password <small>(vuota = chiedi alla connessione)</small>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        )}
        {authKind === 'key' && (
          <label>
            File chiave privata <small>(la passphrase viene chiesta se serve)</small>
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
        <X11Field display={x11} onChange={setX11} />
        {error && <div className="error">{error}</div>}
        <div className="actions">
          {onCancel && (
            <button type="button" onClick={onCancel}>
              Annulla
            </button>
          )}
          <button type="submit" className="primary" disabled={busy || !host.trim()}>
            {busy ? (
              <>
                <span className="spinner spinner-sm spinner-on-accent" aria-hidden /> Connessione…
              </>
            ) : (
              'Connetti'
            )}
          </button>
        </div>
      </form>
    </div>
  )
}
