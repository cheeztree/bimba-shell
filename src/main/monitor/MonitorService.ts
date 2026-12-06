// Polls the server stats for the monitoring bar, only for sessions the renderer is showing.
import type { SessionId } from '@shared/ipc'
import { MONITOR_COMMAND, monitorStats, parseMonitor, type MonitorSample, type MonitorStats } from '@shared/monitor'

export type MonitorUpdate = { sessionId: SessionId; stats: MonitorStats } | { sessionId: SessionId; error: string }

export interface MonitorDeps {
  exec(sessionId: SessionId, command: string): Promise<{ stdout: string; code: number | null }>
  emit(u: MonitorUpdate): void
  intervalMs?: number
}

interface Watch {
  users: number
  timer?: ReturnType<typeof setTimeout>
  prev: { sample: MonitorSample; at: number } | null
  stopped: boolean
}

export class MonitorService {
  private watches = new Map<SessionId, Watch>()

  constructor(private readonly deps: MonitorDeps) {}

  /** Several views may show the same session: counted, polling stops when the last one leaves. */
  start(sessionId: SessionId): void {
    const w = this.watches.get(sessionId)
    if (w) {
      w.users++
      return
    }
    const nw: Watch = { users: 1, prev: null, stopped: false }
    this.watches.set(sessionId, nw)
    void this.tick(sessionId, nw)
  }

  stop(sessionId: SessionId): void {
    const w = this.watches.get(sessionId)
    if (!w || --w.users > 0) return
    this.end(sessionId, w)
  }

  sessionClosed(sessionId: SessionId): void {
    const w = this.watches.get(sessionId)
    if (w) this.end(sessionId, w)
  }

  private end(sessionId: SessionId, w: Watch): void {
    w.stopped = true
    clearTimeout(w.timer)
    this.watches.delete(sessionId)
  }

  private async tick(sessionId: SessionId, w: Watch): Promise<void> {
    try {
      const r = await this.deps.exec(sessionId, MONITOR_COMMAND)
      if (w.stopped) return
      const sample = parseMonitor(r.stdout)
      const now = Date.now()
      this.deps.emit({ sessionId, stats: monitorStats(w.prev?.sample ?? null, sample, w.prev ? now - w.prev.at : 0) })
      w.prev = { sample, at: now }
    } catch (e) {
      if (w.stopped) return
      // not Linux, or exec refused: say it once and stop asking this server
      this.deps.emit({ sessionId, error: (e as Error).message })
      return this.end(sessionId, w)
    }
    w.timer = setTimeout(() => void this.tick(sessionId, w), this.deps.intervalMs ?? 3000)
  }
}
