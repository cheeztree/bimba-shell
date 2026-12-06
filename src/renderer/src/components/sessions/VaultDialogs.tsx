import { useEffect, useState, useSyncExternalStore } from 'react'
import { cleanIpcError, getLibrary, refreshVault, useLibrary } from '../../state/library'

/**
 * Master-password dialogs. Anything that needs the vault calls ensureVault(); <VaultHost/> (mounted
 * once in App) shows the right dialog and resolves the promise.
 */
type Request = { kind: 'unlock' | 'create' | 'change'; reason?: string; remember?: boolean; resolve: (ok: boolean) => void }
let request: Request | null = null
const listeners = new Set<() => void>()
const show = (r: Request | null): void => {
  request = r
  listeners.forEach((l) => l())
}

function ask(kind: Request['kind'], reason?: string, remember?: boolean): Promise<boolean> {
  request?.resolve(false)
  return new Promise((resolve) => show({ kind, reason, remember, resolve }))
}

/** True once the vault is unlocked (asking to create or unlock it if needed). */
export async function ensureVault(reason?: string): Promise<boolean> {
  const v = await refreshVault()
  if (v.state === 'unlocked') return true
  return ask(v.state === 'none' ? 'create' : 'unlock', reason)
}

export const askUnlock = (reason?: string, remember = false): Promise<boolean> => ask('unlock', reason, remember)
export const askChangeMaster = (): Promise<boolean> => ask('change')

export function VaultHost(): React.JSX.Element | null {
  const req = useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => request
  )
  const [dataDir, setDataDir] = useState('')
  useEffect(() => void window.workbench.invoke('app:info').then((i) => setDataDir(i.dataDir)), [])
  if (!req) return null
  const done = (ok: boolean): void => {
    show(null)
    req.resolve(ok)
  }
  if (req.kind === 'create') return <CreateDialog reason={req.reason} dataDir={dataDir} onDone={done} />
  if (req.kind === 'change') return <ChangeDialog onDone={done} />
  return <UnlockDialog reason={req.reason} rememberDefault={!!req.remember} dataDir={dataDir} onDone={done} />
}

function LockIcon(): React.JSX.Element {
  return (
    <div className="vault-icon" aria-hidden="true">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <rect x="5" y="11" width="14" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 018 0v4" />
      </svg>
    </div>
  )
}

function Info({ dataDir }: { dataDir: string }): React.JSX.Element {
  return (
    <div className="vault-info">
      Dati portable in <span className="mono">{dataDir}</span>
      <br />
      Cifratura AES-256-GCM, chiave derivata dalla master password (scrypt).
    </div>
  )
}

function UnlockDialog({
  reason,
  rememberDefault,
  dataDir,
  onDone
}: {
  reason?: string
  rememberDefault: boolean
  dataDir: string
  onDone: (ok: boolean) => void
}): React.JSX.Element {
  const { saved, vault } = useLibrary()
  const [pw, setPw] = useState('')
  const [remember, setRemember] = useState(rememberDefault)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (await window.workbench.invoke('vault:unlock', pw, remember)) {
        await refreshVault()
        onDone(true)
      } else {
        setError('Master password errata')
        setPw('')
      }
    } catch (err) {
      setError(cleanIpcError(err))
    } finally {
      setBusy(false)
    }
  }

  if (confirmReset) {
    return (
      <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && setConfirmReset(false)}>
        <div className="modal danger">
          <h2>Reimpostare la master password?</h2>
          <p>
            Le {vault.secrets} password salvate verranno eliminate. Le sessioni restano: alla prossima connessione la password verrà chiesta di
            nuovo.
          </p>
          <div className="actions">
            <button onClick={() => setConfirmReset(false)}>Annulla</button>
            <button
              className="primary"
              onClick={async () => {
                await window.workbench.invoke('vault:reset')
                await refreshVault()
                onDone(false)
              }}
            >
              Elimina le password salvate
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onDone(false)}>
      <form className="modal vault" onSubmit={(e) => void submit(e)}>
        <div className="vault-head">
          <LockIcon />
          <div>
            <h2>Sblocca le password salvate</h2>
            <span className="dim">
              {saved.sessions.length === 1 ? '1 sessione' : `${saved.sessions.length} sessioni`} ·{' '}
              {vault.secrets === 1 ? '1 segreto cifrato' : `${vault.secrets} segreti cifrati`}
            </span>
          </div>
        </div>
        {reason && <p className="dim">{reason}</p>}
        <label>
          Master password
          <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>
            Ricorda su questo PC
            <br />
            <small className="dim">Su un altro PC la chiederò di nuovo.</small>
          </span>
        </label>
        <Info dataDir={dataDir} />
        {error && <div className="error">{error}</div>}
        <div className="actions spread">
          <span className="links">
            <button type="button" className="link" onClick={() => onDone(false)}>
              Continua senza sbloccare
            </button>
            <button type="button" className="link dim" onClick={() => setConfirmReset(true)}>
              Password dimenticata?
            </button>
          </span>
          <button type="submit" className="primary" disabled={busy || !pw}>
            {busy ? 'Verifica…' : 'Sblocca'}
          </button>
        </div>
      </form>
    </div>
  )
}

function CreateDialog({ reason, dataDir, onDone }: { reason?: string; dataDir: string; onDone: (ok: boolean) => void }): React.JSX.Element {
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [remember, setRemember] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mismatch = pw2.length > 0 && pw !== pw2

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (pw !== pw2) return
    setBusy(true)
    setError(null)
    try {
      await window.workbench.invoke('vault:create', pw, remember)
      await refreshVault()
      onDone(true)
    } catch (err) {
      setError(cleanIpcError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onDone(false)}>
      <form className="modal vault" onSubmit={(e) => void submit(e)}>
        <div className="vault-head">
          <LockIcon />
          <div>
            <h2>Imposta una master password</h2>
            <span className="dim">Protegge le password e le passphrase salvate nelle sessioni.</span>
          </div>
        </div>
        {reason && <p className="dim">{reason}</p>}
        <label>
          Master password
          <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
        </label>
        <label>
          Ripeti la master password
          <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} aria-invalid={mismatch} />
        </label>
        {mismatch && <div className="error">Le due password non coincidono</div>}
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>
            Ricorda su questo PC
            <br />
            <small className="dim">Non la chiederò all'avvio su questo PC; su un altro PC sì.</small>
          </span>
        </label>
        <Info dataDir={dataDir} />
        <p className="dim small">Se la dimentichi, le password salvate non si possono recuperare.</p>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={() => onDone(false)}>
            Annulla
          </button>
          <button type="submit" className="primary" disabled={busy || !pw || pw !== pw2}>
            {busy ? 'Creazione…' : 'Imposta'}
          </button>
        </div>
      </form>
    </div>
  )
}

function ChangeDialog({ onDone }: { onDone: (ok: boolean) => void }): React.JSX.Element {
  const [oldPw, setOldPw] = useState('')
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (pw !== pw2) return setError('Le due password non coincidono')
    setBusy(true)
    setError(null)
    try {
      if (await window.workbench.invoke('vault:change', oldPw, pw)) {
        await refreshVault()
        onDone(true)
      } else setError('La master password attuale è errata')
    } catch (err) {
      setError(cleanIpcError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onDone(false)}>
      <form className="modal vault" onSubmit={(e) => void submit(e)}>
        <h2>Cambia master password</h2>
        <label>
          Master password attuale
          <input type="password" autoFocus value={oldPw} onChange={(e) => setOldPw(e.target.value)} />
        </label>
        <label>
          Nuova master password
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
        </label>
        <label>
          Ripeti la nuova
          <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </label>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={() => onDone(false)}>
            Annulla
          </button>
          <button type="submit" className="primary" disabled={busy || !oldPw || !pw}>
            Cambia
          </button>
        </div>
      </form>
    </div>
  )
}

/** Shown at startup when a vault exists but isn't remembered on this PC (as in the approved mockup). */
export async function unlockAtStartup(): Promise<void> {
  const { vault } = getLibrary()
  if (vault.state === 'locked' && vault.secrets > 0) await askUnlock()
}
