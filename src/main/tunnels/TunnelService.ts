import { randomUUID } from 'node:crypto'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { validateTunnel, type Tunnel, type TunnelInput, type TunnelState } from '@shared/tunnels'
import { readJson, writeJsonAtomic } from '../storage/jsonFile'
import type { SshConnection } from '../ssh/SshConnection'
import { channelError, SocksNegotiator, socksFailure, socksReply } from './socks'

interface TunnelsFile {
  version: 1
  tunnels: Tunnel[]
}

export interface TunnelDeps {
  /** tunnels.json */
  file: string
  /** SSH connection for a tunnel. interactive = may ask the user (password, new host key). */
  open: (t: Tunnel, interactive: boolean) => Promise<SshConnection>
  emit: (state: TunnelState) => void
  /** Called when a tunnel is edited or deleted (forget cached secrets). */
  forget?: (id: string) => void
  /** Wait before each reconnection attempt (the last one repeats). */
  retryDelays?: number[]
}

interface Run {
  tunnel: Tunnel
  state: TunnelState
  conn?: SshConnection
  server?: net.Server
  sockets: Set<Duplex>
  stopped: boolean
  attempt: number
  retryTimer?: NodeJS.Timeout
}

const DEFAULT_RETRY = [2000, 5000, 10000, 30000, 60000]

/** Errors worth retrying by themselves (network); anything else (auth, host key) needs the user. */
const transient = (e: unknown): boolean => {
  const err = e as NodeJS.ErrnoException & { level?: string }
  if (err?.code && /^E[A-Z]+$/.test(err.code)) return true
  return /timed out|timeout|ECONN|EHOST|ENET|EAI_AGAIN|socket hang up|Keepalive|Connection lost/i.test(err?.message ?? '')
}

/** Italian message for a failed listen() on this PC. */
function listenError(e: NodeJS.ErrnoException, host: string, port: number): Error {
  if (e.code === 'EADDRINUSE') return new Error(`La porta ${port} è già in uso su questo PC`)
  if (e.code === 'EACCES') return new Error(`Windows non permette di usare la porta ${port}`)
  if (e.code === 'EADDRNOTAVAIL') return new Error(`L'indirizzo ${host} non appartiene a questo PC`)
  return new Error(`Impossibile mettersi in ascolto su ${host}:${port}: ${e.message}`)
}

/** Pipes a and b both ways; closing or failing either side closes the other. */
function join(a: Duplex, b: Duplex, onClose: () => void): void {
  let done = false
  const end = (): void => {
    if (done) return
    done = true
    a.destroy()
    b.destroy()
    onClose()
  }
  a.on('error', end).on('close', end)
  b.on('error', end).on('close', end)
  a.pipe(b)
  b.pipe(a)
}

export class TunnelService {
  private data: TunnelsFile | null = null
  private writing: Promise<void> = Promise.resolve()
  private runs = new Map<string, Run>()
  private readonly retryDelays: number[]

  constructor(private readonly deps: TunnelDeps) {
    this.retryDelays = deps.retryDelays ?? DEFAULT_RETRY
  }

  // ---- definitions (tunnels.json)

  async list(): Promise<{ tunnels: Tunnel[]; states: TunnelState[] }> {
    const d = await this.load()
    return { tunnels: structuredClone(d.tunnels), states: d.tunnels.map((t) => this.stateOf(t.id)) }
  }

  async save(input: TunnelInput): Promise<{ tunnels: Tunnel[]; id: string }> {
    const d = await this.load()
    const clean = validateTunnel(input)
    if (d.tunnels.some((t) => t.id !== input.id && t.name.toLowerCase() === clean.name.toLowerCase())) throw new Error(`Esiste già un tunnel "${clean.name}"`)
    const i = input.id ? d.tunnels.findIndex((t) => t.id === input.id) : -1
    if (input.id && i < 0) throw new Error('Tunnel non trovato')
    const tunnel: Tunnel = { ...clean, id: input.id ?? randomUUID() }
    if (i >= 0) {
      const wasRunning = this.isActive(tunnel.id)
      const changed = JSON.stringify({ ...d.tunnels[i], name: '', autoStart: false }) !== JSON.stringify({ ...tunnel, name: '', autoStart: false })
      d.tunnels[i] = tunnel
      // A running tunnel picks up new ports / server by restarting; a rename alone leaves it alone.
      if (changed) {
        this.deps.forget?.(tunnel.id)
        if (wasRunning) {
          this.stop(tunnel.id)
          void this.start(tunnel.id).catch(() => {})
        }
      } else {
        const run = this.runs.get(tunnel.id)
        if (run) run.tunnel = tunnel
      }
    } else d.tunnels.push(tunnel)
    await this.persist()
    return { tunnels: structuredClone(d.tunnels), id: tunnel.id }
  }

  /** Adds tunnels from an export file, pointed at the imported sessions; same name = already there. */
  async importTunnels(list: Tunnel[], sessionIds: Map<string, string>): Promise<number> {
    const d = await this.load()
    let n = 0
    for (const t of list) {
      const savedId = sessionIds.get(t?.savedId)
      if (!savedId) continue
      let clean: ReturnType<typeof validateTunnel>
      try {
        clean = validateTunnel({ ...t, id: undefined, savedId })
      } catch {
        continue
      }
      if (d.tunnels.some((x) => x.name.toLowerCase() === clean.name.toLowerCase())) continue
      d.tunnels.push({ ...clean, id: randomUUID() })
      n++
    }
    if (n) await this.persist()
    return n
  }

  async remove(id: string): Promise<Tunnel[]> {
    const d = await this.load()
    this.stop(id)
    this.runs.delete(id)
    this.deps.forget?.(id)
    d.tunnels = d.tunnels.filter((t) => t.id !== id)
    await this.persist()
    return structuredClone(d.tunnels)
  }

  /** Tunnels using a saved session that no longer exists are left as they are (start reports it). */
  async forSession(savedId: string): Promise<Tunnel[]> {
    return (await this.load()).tunnels.filter((t) => t.savedId === savedId)
  }

  // ---- runtime

  stateOf(id: string): TunnelState {
    return structuredClone(this.runs.get(id)?.state ?? { id, state: 'stopped', active: 0, total: 0 })
  }

  private isActive(id: string): boolean {
    const s = this.runs.get(id)?.state.state
    return s === 'starting' || s === 'running' || s === 'retrying'
  }

  /** Starts a tunnel; resolves when it is running, rejects with the reason it could not start. */
  async start(id: string, interactive = true): Promise<void> {
    if (this.isActive(id)) return
    const tunnel = (await this.load()).tunnels.find((t) => t.id === id)
    if (!tunnel) throw new Error('Tunnel non trovato')
    const run: Run = { tunnel, state: { id, state: 'starting', active: 0, total: 0 }, sockets: new Set(), stopped: false, attempt: 0 }
    this.runs.set(id, run)
    this.update(run)
    try {
      await this.connect(run, interactive)
    } catch (e) {
      if (run.stopped) return
      this.teardown(run)
      this.update(run, { state: 'error', error: (e as Error).message, retryAt: undefined })
      throw e
    }
  }

  /** Starts the tunnels marked "start when the app opens". */
  async autoStart(): Promise<void> {
    const d = await this.load()
    for (const t of d.tunnels) if (t.autoStart) void this.start(t.id).catch(() => {})
  }

  stop(id: string): void {
    const run = this.runs.get(id)
    if (!run) return
    run.stopped = true
    this.teardown(run)
    this.update(run, { state: 'stopped', error: undefined, warning: undefined, retryAt: undefined, active: 0 })
  }

  stopAll(): void {
    for (const id of this.runs.keys()) this.stop(id)
  }

  private async connect(run: Run, interactive: boolean): Promise<void> {
    const t = run.tunnel
    // Local side first: a busy port fails at once, before asking for a password.
    if (t.type !== 'remote' && !run.server) run.server = await this.listen(run)
    const conn = await this.deps.open(t, interactive)
    if (run.stopped) {
      conn.close()
      return
    }
    run.conn = conn
    conn.once('close', (reason) => this.lost(run, conn, reason))
    if (t.type === 'remote') await this.forwardIn(run, conn)
    run.attempt = 0
    this.update(run, { state: 'running', error: undefined, retryAt: undefined })
  }

  private listen(run: Run): Promise<net.Server> {
    const { bindHost, bindPort } = run.tunnel
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => this.accept(run, sock))
      server.once('error', (e) => reject(listenError(e, bindHost, bindPort)))
      server.listen(bindPort, bindHost, () => {
        server.removeAllListeners('error')
        server.on('error', (e) => this.update(run, { warning: e.message }))
        resolve(server)
      })
    })
  }

  private forwardIn(run: Run, conn: SshConnection): Promise<void> {
    const { bindHost, bindPort, destHost, destPort } = run.tunnel
    conn.client.on('tcp connection', (_info, accept) => {
      const channel = accept()
      const sock = net.connect(destPort!, destHost!)
      this.track(run, channel)
      sock.once('error', (e) => this.update(run, { warning: `${destHost}:${destPort} su questo PC: ${e.message}` }))
      join(channel, sock, () => this.untrack(run, channel))
    })
    return new Promise((resolve, reject) =>
      conn.client.forwardIn(bindHost, bindPort, (err) => {
        // the caller tears the connection down
        if (!err) return resolve()
        reject(new Error(`Il server non ha aperto la porta ${bindPort} (già occupata, oppure il port forwarding è disabilitato in sshd)`))
      })
    )
  }

  /** A connection arrived on the local port (local or dynamic tunnel). */
  private accept(run: Run, sock: net.Socket): void {
    const conn = run.conn
    if (!conn || conn.isClosed || run.state.state !== 'running') return void sock.destroy()
    sock.on('error', () => {})
    this.track(run, sock)
    sock.once('close', () => this.untrack(run, sock))
    const t = run.tunnel
    type ChannelError = Error & { reason?: number }
    const open = (host: string, port: number, done: (err: ChannelError | undefined, ch?: Duplex) => void): void => {
      conn.client.forwardOut(sock.remoteAddress ?? '127.0.0.1', sock.remotePort ?? 0, host, port, (err, ch) => {
        if (err) this.update(run, { warning: `${host}:${port}: ${channelError(err)}` })
        done(err ?? undefined, ch)
      })
    }

    if (t.type === 'local') {
      sock.pause()
      return open(t.destHost!, t.destPort!, (err, ch) => {
        if (err || !ch) return void sock.destroy()
        if (sock.destroyed) return void ch.destroy()
        join(sock, ch, () => {})
        sock.resume()
      })
    }

    // dynamic: SOCKS handshake, then the same as a local tunnel to the requested address
    const socks = new SocksNegotiator()
    const onData = (chunk: Buffer): void => {
      const step = socks.feed(chunk)
      if (step.reply) sock.write(step.reply)
      if (step.error) {
        this.update(run, { warning: `SOCKS: ${step.error}` })
        return void sock.end()
      }
      if (!step.target) return
      sock.off('data', onData)
      sock.pause()
      const { version, host, port } = step.target
      open(host, port, (err, ch) => {
        if (err || !ch) return void sock.end(socksFailure(version, err?.message ?? '', err?.reason))
        if (sock.destroyed) return void ch.destroy()
        sock.write(socksReply(version, version === 5 ? 0 : 90))
        if (step.rest?.length) ch.write(step.rest)
        join(sock, ch, () => {})
        sock.resume()
      })
    }
    sock.on('data', onData)
  }

  private track(run: Run, s: Duplex): void {
    run.sockets.add(s)
    this.update(run, { active: run.sockets.size, total: run.state.total + 1 })
  }

  private untrack(run: Run, s: Duplex): void {
    if (run.sockets.delete(s)) this.update(run, { active: run.sockets.size })
  }

  /** The SSH connection dropped. */
  private lost(run: Run, conn: SshConnection, reason?: string): void {
    if (run.conn !== conn || run.stopped) return
    run.conn = undefined
    for (const s of run.sockets) s.destroy()
    run.sockets.clear()
    const why = reason ? `Connessione persa: ${reason}` : 'Connessione SSH chiusa'
    if (run.tunnel.reconnect === false) {
      this.teardown(run)
      return this.update(run, { state: 'error', error: why, active: 0 })
    }
    this.scheduleRetry(run, why)
  }

  private scheduleRetry(run: Run, why: string): void {
    const delay = this.retryDelays[Math.min(run.attempt, this.retryDelays.length - 1)]
    run.attempt++
    this.update(run, { state: 'retrying', error: why, active: 0, retryAt: Date.now() + delay })
    run.retryTimer = setTimeout(() => {
      run.retryTimer = undefined
      if (run.stopped) return
      this.update(run, { state: 'starting' })
      this.connect(run, false).catch((e: Error) => {
        if (run.stopped) return
        if (transient(e)) return this.scheduleRetry(run, e.message)
        this.teardown(run)
        this.update(run, { state: 'error', error: e.message, retryAt: undefined })
      })
    }, delay)
  }

  private teardown(run: Run): void {
    clearTimeout(run.retryTimer)
    run.retryTimer = undefined
    for (const s of run.sockets) s.destroy()
    run.sockets.clear()
    run.server?.close()
    run.server = undefined
    const conn = run.conn
    run.conn = undefined
    conn?.close()
  }

  private update(run: Run, patch: Partial<TunnelState> = {}): void {
    run.state = { ...run.state, ...patch }
    if (this.runs.get(run.tunnel.id) === run) this.deps.emit(structuredClone(run.state))
  }

  private async load(): Promise<TunnelsFile> {
    if (!this.data) {
      const raw = await readJson<Partial<TunnelsFile>>(this.deps.file, {})
      const tunnels = Array.isArray(raw.tunnels)
        ? raw.tunnels.filter((t): t is Tunnel => !!t && typeof t.id === 'string' && typeof t.name === 'string' && typeof t.savedId === 'string')
        : []
      this.data = { version: 1, tunnels }
    }
    return this.data
  }

  private persist(): Promise<void> {
    const snapshot = structuredClone(this.data)
    this.writing = this.writing.then(() => writeJsonAtomic(this.deps.file, snapshot))
    return this.writing
  }
}
