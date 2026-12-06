import { useEffect, useState } from 'react'
import type { OperationProgress } from '@shared/ipc'
import { formatSize } from '../lib/format'

/** Bottom-right list of running copy/move operations with progress, speed, ETA and cancel. */
export function OperationsToast(): React.JSX.Element | null {
  const [ops, setOps] = useState<OperationProgress[]>([])

  useEffect(
    () =>
      window.workbench.on('op:progress', (p) => {
        setOps((list) => {
          const i = list.findIndex((o) => o.opId === p.opId)
          const next = i < 0 ? [...list, p] : list.map((o, j) => (j === i ? p : o))
          return next
        })
        if (p.state === 'done' || p.state === 'cancelled') {
          setTimeout(() => setOps((list) => list.filter((o) => o.opId !== p.opId || o.state === 'running')), 3000)
        }
      }),
    []
  )

  if (!ops.length) return null
  return (
    <div className="ops-toast" role="status" aria-live="polite">
      {ops.map((o) => {
        const pct = o.bytesTotal > 0 ? Math.min(100, (o.bytesDone / o.bytesTotal) * 100) : o.filesTotal > 0 ? (o.filesDone / o.filesTotal) * 100 : 0
        const eta = o.speed > 0 && o.bytesTotal > o.bytesDone ? Math.ceil((o.bytesTotal - o.bytesDone) / o.speed) : null
        return (
          <div key={o.opId} className={`op op-${o.state}`}>
            <div className="op-head">
              <span className="op-title">{o.title}</span>
              {o.state === 'running' ? (
                <button className="icon" aria-label="Annulla" title="Annulla" onClick={() => void window.workbench.invoke('op:cancel', o.opId)}>
                  ×
                </button>
              ) : (
                <button className="icon" aria-label="Chiudi" onClick={() => setOps((l) => l.filter((x) => x.opId !== o.opId))}>
                  ×
                </button>
              )}
            </div>
            <div className="op-bar">
              <div style={{ width: `${o.state === 'done' ? 100 : pct}%` }} />
            </div>
            <div className="op-info">
              {o.state === 'running' && (
                <>
                  {o.filesDone}/{o.filesTotal} file
                  {o.bytesTotal > 0 && ` · ${formatSize(o.bytesDone)} di ${formatSize(o.bytesTotal)}`}
                  {o.speed > 0 && ` · ${formatSize(o.speed)}/s`}
                  {eta !== null && ` · ${formatEta(eta)}`}
                  {o.current && <div className="op-current">{o.current}</div>}
                </>
              )}
              {o.state === 'done' && `Completato · ${o.filesDone} file`}
              {o.state === 'cancelled' && 'Annullato'}
              {o.state === 'error' && <span className="error-text">Errore: {o.error}</span>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function formatEta(s: number): string {
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`
}
