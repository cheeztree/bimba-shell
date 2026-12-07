// Server monitoring bar under the session (like MobaXterm): host, CPU with a small graph, RAM,
// network up/down, uptime, logged-in users, disk usage. Polled only while the session is shown.
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@shared/ipc'
import { formatBytes, formatRate, formatUptime, type MonitorStats } from '@shared/monitor'
import { updateLayout } from '../state/settings'
import { useEcho } from '../state/echo'

const HISTORY = 40
const level = (pct: number): string => (pct >= 90 ? 'crit' : pct >= 50 ? 'warn' : '')

function Spark({ values }: { values: number[] }): React.JSX.Element {
  const w = 60
  const h = 18
  const pts = values.map((v, i) => `${(i * w) / (HISTORY - 1)},${h - (v / 100) * (h - 2) - 1}`).join(' ')
  return (
    <svg className="mon-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      {values.length > 1 && <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.2" />}
    </svg>
  )
}

const Icon = ({ d }: { d: string }): React.JSX.Element => (
  <svg className="mon-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden>
    <path d={d} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" />
  </svg>
)
const ICONS = {
  host: 'M2 3h12v8H2zM6 14h4M8 11v3',
  cpu: 'M4 4h8v8H4zM6.5 6.5h3v3h-3zM6 1.5v2.5M10 1.5v2.5M6 12v2.5M10 12v2.5M1.5 6h2.5M1.5 10h2.5M12 6h2.5M12 10h2.5',
  ram: 'M1.5 5h13v6h-13zM4 7.5v1M6.5 7.5v1M9 7.5v1M11.5 7.5v1',
  up: 'M8 13V3M4 7l4-4 4 4',
  down: 'M8 3v10M4 9l4 4 4-4',
  clock: 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM8 5v3l2 1.5',
  user: 'M8 8a2.5 2.5 0 1 0 0-5a2.5 2.5 0 1 0 0 5zM3 14c0-2.8 2.2-4.5 5-4.5s5 1.7 5 4.5',
  disk: 'M2.5 4h11v8h-11zM2.5 9h11M11 10.5h.5',
  keys: 'M1.5 4.5h13v7h-13zM4 7h1M7.5 7h1M11 7h1M5 9.5h6'
}

export function MonitorBar({ sessionId, active }: { sessionId: SessionId; active: boolean }): React.JSX.Element | null {
  const [stats, setStats] = useState<MonitorStats | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cpuHist, setCpuHist] = useState<number[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const echo = useEcho(sessionId)

  useEffect(
    () =>
      window.workbench.on('monitor:update', (u) => {
        if (u.sessionId !== sessionId) return
        if ('error' in u) return setError(u.error)
        setError(null)
        setStats(u.stats)
        if (u.stats.cpu !== null) setCpuHist((h) => [...h, u.stats.cpu!].slice(-HISTORY))
      }),
    [sessionId]
  )
  useEffect(() => {
    if (!active || error) return
    void window.workbench.invoke('monitor:start', sessionId)
    return () => void window.workbench.invoke('monitor:stop', sessionId)
  }, [active, sessionId, error])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const check = (): void => setOverflow(el.scrollWidth > el.clientWidth + 1)
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [stats])

  const close = (
    <button className="mon-close" title="Nascondi la barra di monitoraggio (riattivala dal menu ⋯ del pannello SFTP)" aria-label="Nascondi" onClick={() => updateLayout({ monitorBar: false })}>
      ×
    </button>
  )
  if (error)
    return (
      <div className="monitor-bar off" role="status">
        <span className="dim">Monitoraggio del server non disponibile: {error}</span>
        {close}
      </div>
    )
  const memPct = stats && stats.memTotal ? (100 * stats.memUsed) / stats.memTotal : 0
  const scroll = (dx: number): void => scrollRef.current?.scrollBy({ left: dx, behavior: 'smooth' })
  return (
    <div className="monitor-bar" role="status" aria-label="Monitoraggio del server">
      <div className="mon-items" ref={scrollRef}>
        {!stats ? (
          <span className="mon-item dim">
            <span className="spinner spinner-sm" aria-hidden />
            Lettura dati del server…
          </span>
        ) : (
          <>
            <span className="mon-item" title="Nome del server">
              <Icon d={ICONS.host} />
              {stats.host || '?'}
            </span>
            {echo !== null && (
              <span
                className={`mon-item ${echo >= 250 ? 'crit' : echo >= 100 ? 'warn' : ''}`}
                title="Eco dei tasti: tempo tra un tasto premuto e la sua comparsa nel terminale (mediana degli ultimi 20 tasti). Comprende il viaggio fino al server e ritorno: se è alto, la lentezza viene dalla rete o dal server."
              >
                <Icon d={ICONS.keys} />
                {echo} ms
              </span>
            )}
            <span className={`mon-item ${level(stats.cpu ?? 0)}`} title="Uso CPU">
              <Icon d={ICONS.cpu} />
              {stats.cpu === null ? '…' : `${Math.round(stats.cpu)}%`}
              <Spark values={cpuHist} />
            </span>
            <span className={`mon-item ${level(memPct)}`} title="Memoria usata / totale">
              <Icon d={ICONS.ram} />
              {formatBytes(stats.memUsed)} / {formatBytes(stats.memTotal)}
            </span>
            <span className="mon-item" title="Rete: invio">
              <Icon d={ICONS.up} />
              {formatRate(stats.txRate)}
            </span>
            <span className="mon-item" title="Rete: ricezione">
              <Icon d={ICONS.down} />
              {formatRate(stats.rxRate)}
            </span>
            <span className="mon-item" title="Acceso da">
              <Icon d={ICONS.clock} />
              {formatUptime(stats.uptime)}
            </span>
            {stats.users.length > 0 && (
              <span className="mon-item" title="Utenti collegati">
                <Icon d={ICONS.user} />
                {stats.users.map((u) => (u.count > 1 ? `${u.name} (x${u.count})` : u.name)).join(', ')}
              </span>
            )}
            {stats.disks.map((d) => (
              <span key={d.mount} className={`mon-item ${level(d.pct)}`} title={`Disco montato su ${d.mount}`}>
                <Icon d={ICONS.disk} />
                {d.mount}: {d.pct}%
              </span>
            ))}
          </>
        )}
      </div>
      {overflow && (
        <>
          <button className="mon-arrow" aria-label="Scorri a sinistra" onClick={() => scroll(-200)}>
            ‹
          </button>
          <button className="mon-arrow" aria-label="Scorri a destra" onClick={() => scroll(200)}>
            ›
          </button>
        </>
      )}
      {close}
    </div>
  )
}
