import { useEffect, useState } from 'react'
import type { BackupSummary, ExportOptions } from '@shared/backup'
import { cleanIpcError, loadLibrary, refreshVault, useLibrary } from '../../state/library'
import { loadMacros } from '../../state/macros'
import { loadSettings } from '../../state/settings'
import { loadTunnels } from '../../state/tunnels'
import { askUnlock } from './VaultDialogs'

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** Export servers and configuration to a file. */
export function ExportDialog({ onClose, onDone }: { onClose: () => void; onDone: (msg: string) => void }): React.JSX.Element {
  const { vault } = useLibrary()
  const [opts, setOpts] = useState<Omit<ExportOptions, 'password'>>({ tunnels: true, macros: true, bookmarks: true, settings: true, knownHosts: true })
  const [withSecrets, setWithSecrets] = useState(false)
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const pwError = withSecrets ? (pw.length < 8 ? 'Almeno 8 caratteri' : pw !== pw2 ? 'Le due password non coincidono' : null) : null

  const run = async (): Promise<void> => {
    if (pwError) return
    setBusy(true)
    setError(null)
    try {
      if (withSecrets && vault.state === 'locked' && !(await askUnlock('Per esportare le password salvate'))) return
      const path = await window.workbench.invoke('backup:export', { ...opts, ...(withSecrets ? { password: pw } : {}) })
      if (path) onDone(`Esportato in ${path}`)
    } catch (e) {
      setError(cleanIpcError(e))
    } finally {
      setBusy(false)
    }
  }

  const check = (key: keyof typeof opts, label: string, hint?: string): React.JSX.Element => (
    <label className="check" title={hint}>
      <input type="checkbox" checked={opts[key]} onChange={(e) => setOpts((o) => ({ ...o, [key]: e.target.checked }))} />
      {label}
    </label>
  )

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <form
        className="modal backup-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          void run()
        }}
      >
        <h2>Esporta server e impostazioni</h2>
        <p className="dim">Un file JSON da importare su un altro PC (o da tenere come copia). I server salvati e le cartelle ci sono sempre; poi:</p>
        <div className="backup-checks">
          {check('tunnels', 'Tunnel SSH')}
          {check('macros', 'Macro')}
          {check('bookmarks', 'Preferiti dei pannelli file')}
          {check('settings', 'Impostazioni (aspetto, pannelli, trasferimenti, editor)')}
          {check('knownHosts', 'Impronte dei server già verificati', 'Così sull’altro PC non chiede di nuovo di fidarsi dei server')}
        </div>
        <label className="check">
          <input type="checkbox" checked={withSecrets} disabled={vault.state === 'none'} onChange={(e) => setWithSecrets(e.target.checked)} />
          Includi le password salvate {vault.state === 'none' && <span className="dim">(nessuna password salvata)</span>}
        </label>
        {withSecrets && (
          <div className="backup-pw">
            <p className="dim small">
              Le password vengono cifrate con una password scelta per questo file (non la master password): servirà per importarle.
            </p>
            <input type="password" placeholder="Password del file" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
            <input type="password" placeholder="Ripeti la password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
            {pw && pwError && <div className="dim small">{pwError}</div>}
          </div>
        )}
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={onClose}>
            Annulla
          </button>
          <button type="submit" className="primary" disabled={busy || !!pwError}>
            Esporta…
          </button>
        </div>
      </form>
    </div>
  )
}

/** Pick an export file, show what it contains and add it to what is here. */
export function ImportBackupDialog({ onClose, onDone }: { onClose: () => void; onDone: (msg: string) => void }): React.JSX.Element | null {
  const [summary, setSummary] = useState<(BackupSummary & { file: string }) | null>(null)
  const [withSecrets, setWithSecrets] = useState(true)
  const [pw, setPw] = useState('')
  const [applySettings, setApplySettings] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    window.workbench.invoke('backup:open').then(
      (s) => (s ? setSummary(s) : onClose()),
      (e) => setError(cleanIpcError(e))
    )
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (): Promise<void> => {
    if (!summary) return
    setBusy(true)
    setError(null)
    try {
      const secrets = summary.secrets && withSecrets
      if (secrets) {
        const st = await refreshVault()
        if (st.state === 'locked' && !(await askUnlock('Per importare le password del file'))) return
      }
      const r = await window.workbench.invoke('backup:import', { settings: applySettings, ...(secrets ? { password: pw } : {}) })
      await Promise.all([loadLibrary(), loadSettings(), refreshVault()])
      loadMacros()
      loadTunnels()
      const parts = [
        plural(r.sessionsAdded, 'server importato', 'server importati'),
        r.sessionsSkipped && `${r.sessionsSkipped} già presenti`,
        r.secrets && plural(r.secrets, 'password', 'password'),
        r.tunnels && plural(r.tunnels, 'tunnel', 'tunnel'),
        r.macros && plural(r.macros, 'macro', 'macro'),
        r.bookmarks && plural(r.bookmarks, 'preferito', 'preferiti'),
        r.knownHosts && plural(r.knownHosts, 'impronta', 'impronte'),
        r.settings && 'impostazioni applicate'
      ].filter(Boolean)
      onDone(parts.join(' · '))
    } catch (e) {
      setError(cleanIpcError(e))
    } finally {
      setBusy(false)
    }
  }

  if (!summary && !error) return null // the file picker is open
  const date = summary?.exportedAt ? new Date(summary.exportedAt).toLocaleString('it-IT') : ''
  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <form
        className="modal backup-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          void run()
        }}
      >
        <h2>Importa server e impostazioni</h2>
        {summary && (
          <>
            <p>
              <b>{summary.file}</b>
              {date && <span className="dim"> · esportato il {date}</span>}
            </p>
            <ul className="backup-list">
              <li>
                {plural(summary.sessions, 'server', 'server')} in {plural(summary.folders, 'cartella', 'cartelle')}
                {summary.existing > 0 && <span className="dim"> ({summary.existing} già presenti: non vengono duplicati)</span>}
              </li>
              {summary.tunnels > 0 && <li>{plural(summary.tunnels, 'tunnel', 'tunnel')}</li>}
              {summary.macros > 0 && <li>{plural(summary.macros, 'macro', 'macro')}</li>}
              {summary.bookmarks > 0 && <li>{plural(summary.bookmarks, 'preferito', 'preferiti')}</li>}
              {summary.knownHosts > 0 && <li>{plural(summary.knownHosts, 'impronta di server verificato', 'impronte di server verificati')}</li>}
            </ul>
            <p className="dim small">Si aggiunge a quello che c'è già: niente viene sovrascritto o cancellato.</p>
            {summary.secrets && (
              <>
                <label className="check">
                  <input type="checkbox" checked={withSecrets} onChange={(e) => setWithSecrets(e.target.checked)} />
                  Importa anche le password salvate
                </label>
                {withSecrets && (
                  <div className="backup-pw">
                    <input type="password" placeholder="Password del file" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
                  </div>
                )}
              </>
            )}
            {summary.settings && (
              <label className="check">
                <input type="checkbox" checked={applySettings} onChange={(e) => setApplySettings(e.target.checked)} />
                Usa anche le impostazioni del file (aspetto, pannelli, trasferimenti, editor)
              </label>
            )}
          </>
        )}
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={onClose}>
            {summary ? 'Annulla' : 'Chiudi'}
          </button>
          {summary && (
            <button type="submit" className="primary" disabled={busy || (summary.secrets && withSecrets && !pw)}>
              Importa
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
