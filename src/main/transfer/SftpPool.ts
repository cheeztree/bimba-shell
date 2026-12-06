// SFTP connections reserved for transfers, so a big upload never slows down browsing in the panels.
// Preferred: separate SSH connections (own TCP window, like WinSCP), authenticated again with the
// credentials the user already gave (kept in memory only). If that can't be done silently (2FA with a
// one-time code, agent refused...), extra SFTP channels on the main connection are used instead.
import type { SFTPWrapper } from 'ssh2'
import type { SshConnection } from '../ssh/SshConnection'

interface Idle {
  sftp: SFTPWrapper
  conn?: SshConnection
  timer: ReturnType<typeof setTimeout>
}

export interface SftpLease {
  sftp: SFTPWrapper
  via: 'connection' | 'channel'
  release(broken?: boolean): void
}

/** Idle pooled connections are closed after this long. */
export const POOL_IDLE_MS = 60_000

export class SftpPool {
  private idle: Idle[] = []
  private busy = new Set<{ sftp: SFTPWrapper; conn?: SshConnection }>()
  /** Set after a dedicated connection failed: don't keep trying (and prompting) for every transfer. */
  private dedicatedUnavailable = false
  private closed = false

  constructor(
    private readonly main: SshConnection,
    /** Opens another authenticated connection to the same server without asking the user anything. */
    private readonly openDedicated: (() => Promise<SshConnection>) | null
  ) {}

  get dedicated(): boolean {
    return !!this.openDedicated && !this.dedicatedUnavailable
  }

  async lease(): Promise<SftpLease> {
    if (this.closed) throw new Error('La sessione è chiusa')
    let entry: { sftp: SFTPWrapper; conn?: SshConnection } | undefined
    const idle = this.idle.pop()
    if (idle) {
      clearTimeout(idle.timer)
      entry = { sftp: idle.sftp, conn: idle.conn }
    } else if (this.openDedicated && !this.dedicatedUnavailable) {
      try {
        const conn = await this.openDedicated()
        entry = { sftp: await conn.sftp(), conn }
      } catch {
        this.dedicatedUnavailable = true
      }
    }
    if (!entry) entry = { sftp: await this.main.openSftp() }
    const e = entry
    this.busy.add(e)
    let released = false
    return {
      sftp: e.sftp,
      via: e.conn ? 'connection' : 'channel',
      release: (broken = false) => {
        if (released) return
        released = true
        this.busy.delete(e)
        if (broken || this.closed) return this.dispose(e)
        const timer = setTimeout(() => {
          this.idle = this.idle.filter((x) => x.sftp !== e.sftp)
          this.dispose(e)
        }, POOL_IDLE_MS)
        timer.unref?.()
        this.idle.push({ ...e, timer })
      }
    }
  }

  private dispose(e: { sftp: SFTPWrapper; conn?: SshConnection }): void {
    try {
      if (e.conn) e.conn.close()
      else e.sftp.end()
    } catch {
      // already gone
    }
  }

  /** Number of open pooled connections/channels (for the status bar and tests). */
  get size(): number {
    return this.idle.length + this.busy.size
  }

  closeAll(): void {
    this.closed = true
    for (const i of this.idle) {
      clearTimeout(i.timer)
      this.dispose(i)
    }
    this.idle = []
    for (const b of this.busy) this.dispose(b)
    this.busy.clear()
  }
}
