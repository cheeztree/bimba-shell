import { randomUUID } from 'node:crypto'
import type { ConnectOptions, EventChannels, SessionId } from '@shared/ipc'
import type { KnownHostsStore } from './ssh/hostKeys'
import { SshConnection, type Prompter, type ShellHandle } from './ssh/SshConnection'

type Emit = <K extends keyof EventChannels>(channel: K, payload: EventChannels[K]) => void

interface Session {
  conn: SshConnection
  shell?: ShellHandle
  /** Terminal output is coalesced per tick to keep IPC traffic low under heavy output. */
  pending: string
  flushScheduled: boolean
}

export class SessionManager {
  private sessions = new Map<SessionId, Session>()

  constructor(
    private readonly emit: Emit,
    private readonly knownHosts: KnownHostsStore,
    private readonly prompt: Prompter
  ) {}

  async connect(opts: ConnectOptions): Promise<SessionId> {
    const sessionId = randomUUID()
    const conn = await SshConnection.connect(opts, { knownHosts: this.knownHosts, prompt: this.prompt })
    this.sessions.set(sessionId, { conn, pending: '', flushScheduled: false })
    conn.on('close', (reason) => {
      this.sessions.delete(sessionId)
      this.emit('ssh:status', { sessionId, status: { state: 'closed', reason } })
    })
    return sessionId
  }

  async openTerminal(sessionId: SessionId, cols: number, rows: number): Promise<void> {
    const s = this.require(sessionId)
    if (s.shell) return
    s.shell = await s.conn.openShell(
      cols,
      rows,
      (data) => this.queueData(sessionId, s, data),
      (code) => {
        this.flush(sessionId, s)
        s.shell = undefined
        this.emit('term:exit', { sessionId, code })
      }
    )
  }

  write(sessionId: SessionId, data: string): void {
    this.sessions.get(sessionId)?.shell?.write(data)
  }

  resize(sessionId: SessionId, cols: number, rows: number): void {
    if (cols > 0 && rows > 0) this.sessions.get(sessionId)?.shell?.resize(cols, rows)
  }

  disconnect(sessionId: SessionId): void {
    this.sessions.get(sessionId)?.conn.close()
  }

  disconnectAll(): void {
    for (const s of this.sessions.values()) s.conn.close()
  }

  get(sessionId: SessionId): SshConnection | undefined {
    return this.sessions.get(sessionId)?.conn
  }

  private require(sessionId: SessionId): Session {
    const s = this.sessions.get(sessionId)
    if (!s) throw new Error(`Session not connected: ${sessionId}`)
    return s
  }

  private queueData(sessionId: SessionId, s: Session, data: string): void {
    if (!data) return
    s.pending += data
    if (!s.flushScheduled) {
      s.flushScheduled = true
      setImmediate(() => this.flush(sessionId, s))
    }
  }

  private flush(sessionId: SessionId, s: Session): void {
    s.flushScheduled = false
    if (!s.pending) return
    const data = s.pending
    s.pending = ''
    this.emit('term:data', { sessionId, data })
  }
}
