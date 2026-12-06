import { useEffect, useState } from 'react'
import { defaultBindHost, describeTunnel, LOOPBACK, type Tunnel, type TunnelInput, type TunnelState, type TunnelType } from '@shared/tunnels'
import { ContextMenu, type MenuItem } from '../ContextMenu'
import { ConfirmDialog } from '../files/FileDialogs'
import { cleanIpcError, useLibrary } from '../../state/library'
import { useSettings } from '../../state/settings'
import { deleteTunnel, isActive, loadTunnels, saveTunnel, startTunnel, stopTunnel, useTunnels } from '../../state/tunnels'

interface Props {
  header: React.ReactNode
}

const STATE_LABEL: Record<TunnelState['state'], string> = {
  stopped: 'Fermo',
  starting: 'Avvio…',
  running: 'Attivo',
  retrying: 'Riconnessione…',
  error: 'Errore'
}

function stateText(s: TunnelState | undefined, now: number): string {
  if (!s) return STATE_LABEL.stopped
  if (s.state === 'retrying' && s.retryAt) return `Riconnessione tra ${Math.max(0, Math.ceil((s.retryAt - now) / 1000))} s`
  if (s.state === 'running') return s.active ? `Attivo · ${s.active} ${s.active === 1 ? 'connessione' : 'connessioni'}` : 'Attivo'
  return STATE_LABEL[s.state]
}

/** Address a program on this PC should use (local / SOCKS tunnels). */
const localAddress = (t: Tunnel): string => `${t.bindHost === '0.0.0.0' || t.bindHost === '::' ? '127.0.0.1' : t.bindHost}:${t.bindPort}`

/** Sidebar tab "Tunnel": port forwarding through saved sessions, started and stopped one by one. */
export function TunnelPanel({ header }: Props): React.JSX.Element {
  const { layout } = useSettings()
  const { tunnels, states } = useTunnels()
  const { saved } = useLibrary()
  const [sel, setSel] = useState<string | null>(null)
  const [editing, setEditing] = useState<TunnelInput | null>(null)
  const [deleting, setDeleting] = useState<Tunnel | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => loadTunnels(), [])
  const retrying = Object.values(states).some((s) => s.state === 'retrying')
  useEffect(() => {
    if (!retrying) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [retrying])

  const sessionName = (id: string): string | undefined => saved.sessions.find((s) => s.id === id)?.name
  const toggle = (t: Tunnel): void => {
    setError(null)
    if (isActive(states[t.id])) void stopTunnel(t.id)
    // the reason it failed is shown on the row (state error)
    else void startTunnel(t.id).catch(() => {})
  }
  const anyActive = tunnels.some((t) => isActive(states[t.id]))

  const items = (t: Tunnel): MenuItem[] => {
    const active = isActive(states[t.id])
    return [
      { label: active ? 'Ferma' : 'Avvia', onClick: () => toggle(t) },
      ...(t.type !== 'remote' ? [{ label: `Copia indirizzo ${localAddress(t)}`, onClick: () => void window.workbench.invoke('clip:writeText', localAddress(t)) }] : []),
      { separator: true as const },
      { label: 'Modifica…', shortcut: 'F2', onClick: () => setEditing(t) },
      { label: 'Duplica', onClick: () => setEditing({ ...t, id: undefined, name: `${t.name} (copia)` }) },
      { separator: true as const },
      { label: 'Elimina', shortcut: 'Canc', onClick: () => setDeleting(t) }
    ]
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    const i = tunnels.findIndex((t) => t.id === sel)
    const t = tunnels[i]
    if (e.key === 'ArrowDown') setSel(tunnels[Math.min(tunnels.length - 1, i + 1)]?.id ?? null)
    else if (e.key === 'ArrowUp') setSel(tunnels[Math.max(0, i - 1)]?.id ?? null)
    else if ((e.key === 'Enter' || e.key === ' ') && t) toggle(t)
    else if (e.key === 'F2' && t) setEditing(t)
    else if ((e.key === 'Delete' || e.key === 'F8') && t) setDeleting(t)
    else return
    e.preventDefault()
  }

  return (
    <aside className="sidebar" style={{ width: layout.sidebarWidth }} aria-label="Tunnel">
      {header}
      <div className="sb-tree tn-list" tabIndex={0} onKeyDown={onKeyDown} role="listbox" aria-label="Tunnel SSH">
        {tunnels.map((t) => {
          const s = states[t.id]
          const st = s?.state ?? 'stopped'
          const via = sessionName(t.savedId)
          const problem = st === 'error' || st === 'retrying' ? s?.error : st === 'running' ? s?.warning : undefined
          return (
            <div
              key={t.id}
              className={`tn-row st-${st} ${sel === t.id ? 'sel' : ''}`}
              role="option"
              aria-selected={sel === t.id}
              data-tunnel={t.name}
              onMouseDown={() => setSel(t.id)}
              onDoubleClick={() => toggle(t)}
              onContextMenu={(e) => {
                e.preventDefault()
                setSel(t.id)
                setMenu({ x: e.clientX, y: e.clientY, items: items(t) })
              }}
            >
              <div className="tn-head">
                <span className="tn-dot" aria-hidden />
                <span className="sb-name">{t.name}</span>
                <button
                  className="icon tn-toggle"
                  aria-label={isActive(s) ? `Ferma ${t.name}` : `Avvia ${t.name}`}
                  title={isActive(s) ? 'Ferma' : 'Avvia'}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle(t)
                  }}
                >
                  {isActive(s) ? '■' : '▶'}
                </button>
              </div>
              <div className="tn-desc" title={describeTunnel(t)}>
                {describeTunnel(t)}
              </div>
              <div className="tn-meta">
                <span className={via ? '' : 'tn-missing'}>{via ? `via ${via}` : 'sessione eliminata'}</span>
                <span className="tn-state">{stateText(s, now)}</span>
              </div>
              {problem && (
                <div className={st === 'running' ? 'tn-warning' : 'tn-error'} title={problem}>
                  {problem}
                </div>
              )}
            </div>
          )
        })}
        {!tunnels.length && (
          <div className="sb-empty">
            Nessun tunnel. Un tunnel porta una porta di questo PC su un servizio raggiungibile dal server (es. un database), o il contrario.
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
        <button
          className="primary"
          onClick={() => {
            if (!saved.sessions.length) return setError('Prima salva una sessione: il tunnel usa il suo server, utente e password.')
            setEditing({ name: '', type: 'local', savedId: saved.sessions[0].id, bindHost: '', bindPort: 0, destHost: 'localhost', destPort: 0, reconnect: true })
          }}
        >
          + Nuovo tunnel
        </button>
        {anyActive && <button onClick={() => tunnels.forEach((t) => isActive(states[t.id]) && void stopTunnel(t.id))}>■ Ferma tutti</button>}
      </div>

      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {editing && (
        <TunnelEditor
          initial={editing}
          onCancel={() => setEditing(null)}
          onSave={async (t, start) => {
            const id = await saveTunnel(t)
            setSel(id)
            setEditing(null)
            if (start) void startTunnel(id).catch(() => {})
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="Elimina tunnel"
          message={`Eliminare il tunnel "${deleting.name}"?${isActive(states[deleting.id]) ? ' È attivo: verrà fermato.' : ''}`}
          confirmLabel="Elimina"
          danger
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            void deleteTunnel(deleting.id)
            setDeleting(null)
          }}
        />
      )}
    </aside>
  )
}

const TYPES: { type: TunnelType; label: string; help: string }[] = [
  { type: 'local', label: 'Locale (-L)', help: 'Una porta di questo PC raggiunge, attraverso il server, un servizio che il server vede (es. un database interno).' },
  { type: 'remote', label: 'Remoto (-R)', help: 'Una porta sul server raggiunge un servizio di questo PC o della tua rete (es. mostrare un sito in sviluppo).' },
  { type: 'dynamic', label: 'Dinamico (SOCKS)', help: 'Un proxy SOCKS su questo PC: browser e programmi configurati per usarlo navigano come se fossero sul server.' }
]

const portValue = (s: string): number => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN)

export function TunnelEditor({
  initial,
  onSave,
  onCancel
}: {
  initial: TunnelInput
  onSave: (t: TunnelInput, start: boolean) => Promise<void>
  onCancel: () => void
}): React.JSX.Element {
  const { saved } = useLibrary()
  const [name, setName] = useState(initial.name)
  const [type, setType] = useState<TunnelType>(initial.type)
  const [savedId, setSavedId] = useState(initial.savedId)
  const [bindPort, setBindPort] = useState(initial.bindPort ? String(initial.bindPort) : '')
  const [destHost, setDestHost] = useState(initial.destHost ?? 'localhost')
  const [destPort, setDestPort] = useState(initial.destPort ? String(initial.destPort) : '')
  const [open, setOpen] = useState(!!initial.bindHost && !LOOPBACK.has(initial.bindHost))
  const [autoStart, setAutoStart] = useState(!!initial.autoStart)
  const [reconnect, setReconnect] = useState(initial.reconnect !== false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const server = saved.sessions.find((s) => s.id === savedId)
  const serverLabel = server ? `${server.username}@${server.host}` : 'il server'
  const bp = bindPort || '…'
  const dest = `${destHost || '…'}:${destPort || '…'}`
  const scheme =
    type === 'local'
      ? `Questo PC :${bp}  →  ${serverLabel}  →  ${dest}`
      : type === 'remote'
        ? `${serverLabel} :${bp}  →  questo PC  →  ${dest}`
        : `Proxy SOCKS su questo PC :${bp}  →  ${serverLabel}  →  qualsiasi destinazione`

  const submit = async (e: React.FormEvent, start: boolean): Promise<void> => {
    e.preventDefault()
    setError(null)
    // Keep the address the user had if it was a specific one; the checkbox only switches between "this PC" and "everyone".
    const custom = initial.bindHost && !LOOPBACK.has(initial.bindHost) && initial.bindHost !== '0.0.0.0' ? initial.bindHost : null
    const bindHost = open ? (custom ?? '0.0.0.0') : defaultBindHost(type)
    setBusy(true)
    try {
      await onSave(
        {
          id: initial.id,
          name: name.trim() || (type === 'dynamic' ? `SOCKS ${bindPort}` : `${destHost}:${destPort}`),
          type,
          savedId,
          bindHost,
          bindPort: portValue(bindPort),
          destHost: type === 'dynamic' ? undefined : destHost,
          destPort: type === 'dynamic' ? undefined : portValue(destPort),
          autoStart,
          reconnect
        },
        start
      )
    } catch (err) {
      setError(cleanIpcError(err))
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onCancel()}>
      <form className="modal tunnel-editor" onSubmit={(e) => void submit(e, false)} aria-label="Tunnel">
        <h2>{initial.id ? 'Modifica tunnel' : 'Nuovo tunnel'}</h2>
        <div className="segmented tn-types" role="radiogroup" aria-label="Tipo di tunnel">
          {TYPES.map((t) => (
            <button key={t.type} type="button" role="radio" aria-checked={type === t.type} className={type === t.type ? 'on' : ''} onClick={() => setType(t.type)}>
              {t.label}
            </button>
          ))}
        </div>
        <small className="dim">{TYPES.find((t) => t.type === type)!.help}</small>
        <label>
          Nome
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={type === 'dynamic' ? 'es. Proxy ufficio' : 'es. Database produzione'} />
        </label>
        <label>
          Server SSH (sessione salvata)
          <select value={savedId} onChange={(e) => setSavedId(e.target.value)}>
            {!server && <option value={savedId}>(sessione eliminata)</option>}
            {saved.sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.folder ? `${s.folder}/` : ''}
                {s.name} — {s.username}@{s.host}
                {s.port !== 22 ? `:${s.port}` : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="row">
          <label className="grow">
            {type === 'remote' ? 'Porta sul server' : 'Porta su questo PC'}
            <input inputMode="numeric" value={bindPort} onChange={(e) => setBindPort(e.target.value)} placeholder={type === 'dynamic' ? '1080' : '8080'} />
          </label>
          {type !== 'dynamic' && (
            <>
              <label className="grow">
                {type === 'local' ? 'Destinazione (vista dal server)' : 'Destinazione (vista da questo PC)'}
                <input value={destHost} onChange={(e) => setDestHost(e.target.value)} placeholder="localhost" />
              </label>
              <label className="port">
                Porta
                <input inputMode="numeric" value={destPort} onChange={(e) => setDestPort(e.target.value)} placeholder="5432" />
              </label>
            </>
          )}
        </div>
        <div className="tn-scheme" aria-label="Schema del tunnel">
          {scheme}
        </div>
        <label className="check">
          <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} />
          <span>{type === 'remote' ? 'Accetta connessioni da altri computer verso il server' : 'Accetta connessioni da altri computer della rete'}</span>
        </label>
        {open && (
          <small className="tn-open-warning">
            {type === 'remote'
              ? 'Funziona solo se sshd ha "GatewayPorts clientspecified" o "yes". Chiunque raggiunga il server potrà usare il tunnel.'
              : 'Chiunque raggiunga questo PC potrà usare il tunnel, senza password. Windows può chiedere di consentire l’accesso nel firewall.'}
          </small>
        )}
        <label className="check">
          <input type="checkbox" checked={reconnect} onChange={(e) => setReconnect(e.target.checked)} />
          <span>Riconnetti automaticamente se la connessione cade</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={autoStart} onChange={(e) => setAutoStart(e.target.checked)} />
          <span>Avvia all'apertura del programma</span>
        </label>
        {error && <div className="error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={onCancel}>
            Annulla
          </button>
          <button type="submit" disabled={busy}>
            Salva
          </button>
          <button type="button" className="primary" disabled={busy} onClick={(e) => void submit(e, true)}>
            Salva e avvia
          </button>
        </div>
      </form>
    </div>
  )
}
