import { useEffect, useRef } from 'react'
import type { QueueAction, QueueItem } from '@shared/ipc'
import { formatSize } from '../lib/format'
import { reloadQueue, startQueueSync, useQueue } from '../state/queue'
import { updateLayout, updateSettings, useSettings } from '../state/settings'
import { Splitter } from './Splitter'
import { DragGrip } from './edgeDrag'
import { TransferCard } from './TransferCard'

const ARROW: Record<QueueItem['direction'], string> = { up: '↑', down: '↓', remote: '⇄', local: '→' }
const ARROW_TITLE: Record<QueueItem['direction'], string> = { up: 'Upload', down: 'Download', remote: 'Da server a server', local: 'Su questo PC' }

/**
 * Transfer queue at the bottom (or top) of the window (all sessions): a summary bar that expands into
 * the full list. Open/closed state, height and side are part of the layout settings.
 */
export function QueuePanel({
  side = 'bottom',
  onDragStart
}: {
  side?: 'top' | 'bottom'
  /** pointerdown on the title bar: drag the queue to the other edge. */
  onDragStart?: (e: React.PointerEvent) => void
}): React.JSX.Element | null {
  const items = useQueue()
  const settings = useSettings()
  const { queueOpen, queueHeight } = settings.layout
  const boxRef = useRef<HTMLDivElement>(null)

  useEffect(() => startQueueSync(), [])

  const count = (s: QueueItem['state'][]): number => items.filter((i) => s.includes(i.state)).length
  const running = count(['running'])
  const waiting = count(['queued', 'retrying'])
  const paused = count(['paused'])
  const errors = count(['error'])
  const done = count(['done'])
  const active = items.filter((i) => i.state === 'running' || i.state === 'queued' || i.state === 'retrying' || i.state === 'paused')
  const total = active.reduce((n, i) => n + i.bytesTotal, 0)
  const doneBytes = active.reduce((n, i) => n + i.bytesDone, 0)
  const speed = items.reduce((n, i) => n + (i.state === 'running' ? i.speed : 0), 0)
  const allPaused = active.length > 0 && active.every((i) => i.state === 'paused')

  const act = (id: string, a: QueueAction): void => {
    void window.workbench.invoke('queue:action', id, a).then(() => (a === 'up' || a === 'down' ? reloadQueue() : undefined))
  }
  const parts = [
    running && `${running} in corso`,
    waiting && `${waiting} in attesa`,
    paused && `${paused} in pausa`,
    errors && `${errors} ${errors === 1 ? 'errore' : 'errori'}`,
    done && `${done} ${done === 1 ? 'completato' : 'completati'}`
  ].filter(Boolean)
  const summary = parts.length ? parts.join(' · ') : 'Nessun trasferimento'

  const resize = (y: number): void => {
    const top = boxRef.current?.getBoundingClientRect().top ?? 0
    const h = side === 'top' ? y - top : window.innerHeight - y
    updateLayout({ queueHeight: Math.round(Math.max(100, Math.min(window.innerHeight - 200, h))) })
  }
  const splitter = <Splitter direction="row" onDrag={resize} onDoubleClick={() => updateLayout({ queueHeight: 220 })} />
  return (
    <>
      {queueOpen && side === 'bottom' && splitter}
      <div ref={boxRef} className={`queue queue-${side} ${queueOpen ? 'open' : ''}`} style={queueOpen ? { height: queueHeight } : undefined}>
        {!queueOpen && <TransferCard items={items} side={side} onOpen={() => updateLayout({ queueOpen: true })} />}
        <div className="queue-head" onPointerDown={onDragStart}>
          <DragGrip title="Trascina per spostare la coda in alto o in basso" />
          <button className="queue-toggle" onClick={() => updateLayout({ queueOpen: !queueOpen })} aria-expanded={queueOpen} title={queueOpen ? 'Comprimi coda' : 'Espandi coda'}>
            <span className="queue-title">Coda trasferimenti</span>
            <span className="queue-summary">{summary}</span>
            {total > 0 && (
              <span className="queue-mini" aria-hidden>
                <span style={{ width: `${Math.min(100, (doneBytes / total) * 100)}%` }} />
              </span>
            )}
            {speed > 0 && <span className="queue-speed">{formatSize(speed)}/s</span>}
          </button>
          <span className="spacer" />
          {queueOpen && (
            <>
              <label className="queue-parallel" title="Trasferimenti contemporanei, ognuno sulla propria connessione SFTP">
                Paralleli
                <select
                  value={settings.transfers.maxParallel}
                  onChange={(e) => updateSettings((s) => ({ ...s, transfers: { ...s.transfers, maxParallel: Number(e.target.value) } }))}
                >
                  {[1, 2, 3, 4, 6, 8].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <label className="queue-parallel" title="Tentativi automatici dopo un errore di rete">
                Tentativi
                <select
                  value={settings.transfers.autoRetry}
                  onChange={(e) => updateSettings((s) => ({ ...s, transfers: { ...s.transfers, autoRetry: Number(e.target.value) } }))}
                >
                  {[0, 1, 3, 5, 10].map((n) => (
                    <option key={n} value={n}>
                      {n === 0 ? 'no' : n}
                    </option>
                  ))}
                </select>
              </label>
              <label
                className="queue-parallel"
                title="Scrive in &quot;nome.wbpart&quot; e rinomina a trasferimento completo: nessun file a metà col nome vero, e si può riprendere. Disattiva per server che non permettono di rinominare."
              >
                <input
                  type="checkbox"
                  checked={settings.transfers.tempName}
                  onChange={(e) => updateSettings((s) => ({ ...s, transfers: { ...s.transfers, tempName: e.target.checked } }))}
                />
                Nome temporaneo
              </label>
              <label
                className="queue-parallel"
                title="Scaricando una cartella dal server, il server la comprime al volo (tar.gz) e qui viene estratta mentre arriva: molto più veloce con tanti file piccoli. Serve un server Linux con tar; altrimenti si scarica normalmente."
              >
                <input
                  type="checkbox"
                  checked={settings.transfers.compress === true}
                  onChange={(e) => updateSettings((s) => ({ ...s, transfers: { ...s.transfers, compress: e.target.checked } }))}
                />
                Cartelle compresse
              </label>
              <button disabled={!active.length} onClick={() => void window.workbench.invoke('queue:pauseAll', !allPaused)}>
                {allPaused ? 'Riprendi tutto' : 'Pausa tutto'}
              </button>
              <button disabled={!items.some((i) => ['done', 'error', 'cancelled'].includes(i.state))} onClick={() => void window.workbench.invoke('queue:clearFinished')}>
                Rimuovi completati
              </button>
            </>
          )}
          <button className="icon" aria-label={queueOpen ? 'Comprimi coda' : 'Espandi coda'} onClick={() => updateLayout({ queueOpen: !queueOpen })}>
            {queueOpen === (side === 'bottom') ? '▼' : '▲'}
          </button>
        </div>
        {queueOpen && (
          <div className="queue-list" role="table" aria-label="Coda trasferimenti">
            <div className="queue-row queue-cols" role="row">
              <span />
              <span>Origine</span>
              <span>Destinazione</span>
              <span>Avanzamento</span>
              <span className="right">Velocità</span>
              <span className="right">ETA</span>
              <span>Stato</span>
              <span />
            </div>
            {!items.length && <div className="queue-empty">Copia, incolla o trascina file per aggiungerli alla coda.</div>}
            {items.map((i, idx) => (
              <Row key={i.id} item={i} first={idx === 0} last={idx === items.length - 1} act={act} />
            ))}
          </div>
        )}
      </div>
      {queueOpen && side === 'top' && splitter}
    </>
  )
}

function Row({ item: i, first, last, act }: { item: QueueItem; first: boolean; last: boolean; act: (id: string, a: QueueAction) => void }): React.JSX.Element {
  const pct = i.state === 'done' ? 100 : i.bytesTotal > 0 ? Math.min(100, (i.bytesDone / i.bytesTotal) * 100) : i.filesTotal > 0 ? (i.filesDone / i.filesTotal) * 100 : 0
  const eta = i.state === 'running' && i.speed > 0 && i.bytesTotal > i.bytesDone ? formatEta(Math.ceil((i.bytesTotal - i.bytesDone) / i.speed)) : ''
  const finished = i.state === 'done' || i.state === 'error' || i.state === 'cancelled'
  const detail = i.errors.length ? i.errors.slice(0, 10).map((e) => `${e.path}: ${e.message}`).join('\n') + (i.errors.length > 10 ? `\n… altri ${i.errors.length - 10}` : '') : i.error
  return (
    <div className={`queue-row st-${i.state}`} role="row">
      <span className="queue-dir" title={ARROW_TITLE[i.direction] + (i.move ? ' (sposta)' : '')}>
        {ARROW[i.direction]}
      </span>
      <span className="ellipsis" title={`${i.title} — da ${i.sourceLabel}${i.current ? `\n${i.current}` : ''}`}>
        {i.title}
        {i.filesTotal > 1 && <small> · {i.filesTotal} file · {formatSize(i.bytesTotal)}</small>}
        {i.filesTotal === 1 && i.bytesTotal > 0 && <small> · {formatSize(i.bytesTotal)}</small>}
      </span>
      <span className="ellipsis mono-path" title={`${i.targetLabel}: ${i.destDir}`}>
        {i.destDir}
      </span>
      <span className="queue-progress">
        <span className="bar">
          <span style={{ width: `${pct}%` }} />
        </span>
        <span className="pct">{Math.floor(pct)}%</span>
      </span>
      <span className="right">{i.state === 'running' && i.speed > 0 ? `${formatSize(i.speed)}/s` : ''}</span>
      <span className="right">{eta}</span>
      <span className="queue-state" title={detail}>
        {stateLabel(i)}
      </span>
      <span className="queue-actions">
        {i.state === 'queued' && (
          <>
            <button className="icon" title="Sposta su" aria-label="Sposta su" disabled={first} onClick={() => act(i.id, 'up')}>
              ▲
            </button>
            <button className="icon" title="Sposta giù" aria-label="Sposta giù" disabled={last} onClick={() => act(i.id, 'down')}>
              ▼
            </button>
          </>
        )}
        {!i.external && (i.state === 'running' || i.state === 'queued' || i.state === 'retrying') && (
          <button className="icon" title="Pausa" aria-label="Pausa" onClick={() => act(i.id, 'pause')}>
            ⏸
          </button>
        )}
        {i.state === 'paused' && (
          <button className="icon" title="Riprendi" aria-label="Riprendi" onClick={() => act(i.id, 'resume')}>
            ▶
          </button>
        )}
        {!i.external && (i.state === 'error' || i.state === 'cancelled' || i.state === 'retrying') && (
          <button className="icon" title="Riprova" aria-label="Riprova" onClick={() => act(i.id, 'retry')}>
            ⟳
          </button>
        )}
        <button
          className="icon"
          title={finished ? 'Rimuovi dalla coda' : 'Annulla'}
          aria-label={finished ? 'Rimuovi dalla coda' : 'Annulla'}
          onClick={() => act(i.id, finished ? 'remove' : 'cancel')}
        >
          ✕
        </button>
      </span>
    </div>
  )
}

function stateLabel(i: QueueItem): string {
  switch (i.state) {
    case 'queued':
      return 'In attesa'
    case 'running':
      return i.attempt > 1 ? `In corso · tentativo ${i.attempt}/${i.maxAttempts}` : 'In corso'
    case 'paused':
      return 'In pausa'
    case 'retrying':
      return `Errore · riprovo ${i.attempt + 1}/${i.maxAttempts}`
    case 'done':
      return i.skipped ? `Completato · ${i.skipped} saltati` : 'Completato'
    case 'error':
      return i.errors.length ? `Errore · ${i.errors.length} non trasferiti` : `Errore: ${i.error ?? ''}`
    case 'cancelled':
      return 'Annullato'
  }
}

function formatEta(s: number): string {
  if (s < 60) return `0:${String(s).padStart(2, '0')}`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}:${String(s % 60).padStart(2, '0')}`
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}
