// Floating progress card above the closed transfer queue: copies started by Ctrl+V or drag & drop show
// their progress right away, without opening the queue. Finished items stay a few seconds, then the card
// goes away by itself; × hides it until the next new transfer.
import { useEffect, useRef, useState } from 'react'
import type { QueueItem } from '@shared/ipc'
import { formatSize } from '../lib/format'

const LINGER_MS = 5000
const MAX_ROWS = 4
const ARROW: Record<QueueItem['direction'], string> = { up: '↑', down: '↓', remote: '⇄', local: '→' }
const isFinished = (i: QueueItem): boolean => i.state === 'done' || i.state === 'error' || i.state === 'cancelled'

function status(i: QueueItem, pct: number): string {
  switch (i.state) {
    case 'running':
      return `${Math.floor(pct)}%${i.speed > 0 ? ` · ${formatSize(i.speed)}/s` : ''}`
    case 'queued':
      return 'In attesa'
    case 'paused':
      return 'In pausa'
    case 'retrying':
      return 'Nuovo tentativo…'
    case 'done':
      return i.errors.length ? `Completato, ${i.errors.length} con errori` : 'Completato'
    case 'error':
      return 'Errore'
    default:
      return 'Annullato'
  }
}

export function TransferCard({ items, side, onOpen }: { items: QueueItem[]; side: 'top' | 'bottom'; onOpen: () => void }): React.JSX.Element | null {
  // when each item was first seen finished (items already finished at startup count as old)
  const finishedAt = useRef<Map<string, number> | null>(null)
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const [, rerender] = useState(0)
  const now = Date.now()
  if (!finishedAt.current) finishedAt.current = new Map(items.filter(isFinished).map((i) => [i.id, 0]))
  for (const i of items) if (isFinished(i) && !finishedAt.current.has(i.id)) finishedAt.current.set(i.id, now)

  const shown = items.filter((i) => !dismissed.has(i.id) && (!isFinished(i) || now - (finishedAt.current!.get(i.id) ?? 0) < LINGER_MS))
  const lingering = shown.some(isFinished)
  useEffect(() => {
    if (!lingering) return
    const t = setTimeout(() => rerender((n) => n + 1), 500)
    return () => clearTimeout(t)
  })
  if (!shown.length) return null

  const active = shown.filter((i) => !isFinished(i))
  return (
    <div className={`transfer-card card-${side}`} role="status" aria-label="Trasferimenti in corso">
      <div className="tc-head">
        <span className="tc-title">{active.length ? `Trasferimenti (${active.length})` : 'Trasferimenti completati'}</span>
        <span className="spacer" />
        <button className="tc-link" onClick={onOpen}>
          Apri coda
        </button>
        <button className="icon" title="Nascondi fino al prossimo trasferimento" aria-label="Nascondi" onClick={() => setDismissed(new Set(items.map((i) => i.id)))}>
          ×
        </button>
      </div>
      {shown.slice(0, MAX_ROWS).map((i) => {
        const pct = i.state === 'done' ? 100 : i.bytesTotal > 0 ? Math.min(100, (i.bytesDone / i.bytesTotal) * 100) : i.filesTotal > 0 ? (i.filesDone / i.filesTotal) * 100 : 0
        return (
          <button key={i.id} className={`tc-row st-${i.state}`} onClick={onOpen} title={`${i.sourceLabel} → ${i.targetLabel}${i.error ? `\n${i.error}` : ''}`}>
            <span className="tc-name">
              <span className="tc-dir">{ARROW[i.direction]}</span>
              <span className="ellipsis">{i.title}</span>
            </span>
            <span className="tc-bar">
              <span style={{ width: `${pct}%` }} />
            </span>
            <span className="tc-status">{status(i, pct)}</span>
          </button>
        )
      })}
      {shown.length > MAX_ROWS && (
        <button className="tc-more" onClick={onOpen}>
          e altri {shown.length - MAX_ROWS}…
        </button>
      )}
    </div>
  )
}
