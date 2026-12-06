import { randomUUID } from 'node:crypto'
import type { ConnectOptions, EventChannels, SessionId } from '@shared/ipc'
import type { KnownHostsStore } from './ssh/hostKeys'
import { SshConnection, type Prompter, type ShellHandle } from './ssh/SshConnection'
import { RemoteFs } from './fs/RemoteFs'
import { hostId } from './ssh/hostKeys'
import { SftpPool, type SftpLease } from './transfer/SftpPool'

type Emit = <K extends keyof EventChannels>(channel: K, payload: EventChannels[K]) => void

interface Session {
  conn: SshConnection
  fs: RemoteFs
  hostId: string
  /** X display for X11 forwarding, if enabled. */
  x11?: string
  /** tmux session the terminal runs in, if any. */
  tmux?: string
  /** SFTP connections reserved for the transfer queue. */
  pool: SftpPool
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
    // Remember what the user typed (memory only, never on disk) so the transfer pool can open
    // more connections without asking again. One-time codes (keyboard-interactive) are not kept.
    const secrets: { password?: string; passphrase?: string } = {}
    const recording: Prompter = async (req) => {
      const a = await this.prompt(req)
      if (a?.kind === 'text' && req.kind === 'password') secrets.password = a.value
      if (a?.kind === 'text' && req.kind === 'passphrase') secrets.passphrase = a.value
      return a
    }
    const conn = await SshConnection.connect(opts, { knownHosts: this.knownHosts, prompt: recording })
    const pool = new SftpPool(conn, this.dedicatedOpener(opts, secrets))
    this.sessions.set(sessionId, {
      conn,
      fs: new RemoteFs(() => conn.sftp()),
      hostId: `${opts.username}@${hostId(opts.host, opts.port)}`,
      x11: opts.x11,
      tmux: opts.tmux,
      pool,
      pending: '',
      flushScheduled: false
    })
    conn.on('close', (reason) => {
      pool.closeAll()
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
      },
      s.x11,
      s.tmux
    )
  }

  write(sessionId: SessionId, data: string): void {
    this.sessions.get(sessionId)?.shell?.write(data)
  }

  resize(sessionId: SessionId, cols: number, rows: number): void {
    if (cols > 0 && rows > 0) this.sessions.get(sessionId)?.shell?.resize(cols, rows)
  }

  /**
   * How to open another connection for transfers with no prompts: same options plus the secrets the
   * user already entered. Every prompt is answered "no" (so a changed host key or an OTP request
   * makes it fail, and the pool falls back to channels on the main connection).
   */
  private dedicatedOpener(opts: ConnectOptions, secrets: { password?: string; passphrase?: string }): (() => Promise<SshConnection>) | null {
    if (opts.auth.type === 'keyboard-interactive') return null
    return () => {
      const auth = { ...opts.auth }
      if (auth.type === 'password') auth.password = auth.password ?? secrets.password
      if (auth.type === 'key') auth.passphrase = auth.passphrase ?? secrets.passphrase
      return SshConnection.connect({ ...opts, auth }, { knownHosts: this.knownHosts, prompt: async () => null })
    }
  }

  /** A pooled SFTP connection for one transfer; give it back with release(). */
  leaseTransfer(sessionId: SessionId): Promise<SftpLease> {
    return this.require(sessionId).pool.lease()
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

  remoteFs(sessionId: SessionId): RemoteFs {
    return this.require(sessionId).fs
  }

  hostId(sessionId: SessionId): string {
    return this.require(sessionId).hostId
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
