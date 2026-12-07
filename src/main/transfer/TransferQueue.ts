// Background transfer queue, WinSCP-style: N items in parallel (each on its own SFTP connection from the
// pool), pause/resume/cancel per item, reordering, automatic retry with resume of partial files.
import { randomUUID } from 'node:crypto'
import type { ConflictSide, FsRef, QueueItem, QueueState, TransferRequest } from '@shared/ipc'
import type { ConflictAction } from '@shared/clipboard'
import {
  copyItems,
  CopyCancelledError,
  isTransientError,
  newResumeState,
  PAUSE_REASON,
  type ConflictQuestion,
  type ConflictReply,
  type CopyProgress,
  type CopyResult,
  type Endpoint,
  type ResumeState
} from './CopyEngine'

export interface EndpointLease {
  endpoint: Endpoint
  /** Gives the connection back to the pool; `broken` closes it instead (after a network error). */
  release(broken?: boolean): void
  via?: 'connection' | 'channel'
}

export interface QueueDeps {
  /** A file system endpoint reserved for one transfer (remote: a pooled SFTP connection). */
  lease(ref: FsRef): Promise<EndpointLease>
  label(ref: FsRef): string
  askConflict(q: { name: string; source: ConflictSide; target: ConflictSide; sourceLabel: string; targetLabel: string }): Promise<ConflictReply>
  emit(item: QueueItem): void
  emitRemoved(ids: string[]): void
  /** Delay before each automatic retry, ms. */
  retryDelays?: number[]
}

export interface AddOptions {
  title?: string
  /** Pre-answered conflict policy (e.g. staging for Explorer always overwrites). */
  conflict?: ConflictAction
  /** Runs in main when the item completes without errors. */
  onDone?: (r: CopyResult) => Promise<void> | void
}

/** Progress of a copy done by another program (see TransferQueue.track). */
export interface ExternalTransfer {
  readonly id: string
  progress(p: { bytesDone: number; filesDone: number; current?: string }): void
  finish(state: 'done' | 'error' | 'cancelled', error?: string): void
  readonly finished: boolean
}

export interface TrackOptions {
  title: string
  direction: QueueItem['direction']
  source: FsRef
  targetLabel: string
  destDir: string
  bytesTotal: number
  filesTotal: number
  /** The user cancelled it from the queue. */
  onCancel: () => void
}

interface Job {
  item: QueueItem
  req: TransferRequest
  opts: AddOptions
  resume: ResumeState
  ac?: AbortController
  /** External item: stops the other program's copy. */
  cancelExternal?: () => void
  /** What the user asked while it was running. */
  stopIntent?: 'pause' | 'cancel'
  retryTimer?: ReturnType<typeof setTimeout>
  done: Promise<CopyResult | null>
  settle: (r: CopyResult | null) => void
  speedSample: { t: number; bytes: number }
  lastEmit: number
}

const FINISHED: QueueState[] = ['done', 'error', 'cancelled']

const sameRef = (a: FsRef, b: FsRef): boolean => a.kind === b.kind && (a.kind === 'local' || a.sessionId === (b as { sessionId: string }).sessionId)
export function parentOfPath(ref: FsRef, p: string): string {
  if (ref.kind === 'remote') {
    const i = p.replace(/\/+$/, '').lastIndexOf('/')
    return i <= 0 ? '/' : p.slice(0, i)
  }
  const t = p.replace(/[\\/]+$/, '')
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'))
  const d = i < 0 ? t : t.slice(0, i)
  return /^[a-zA-Z]:$/.test(d) ? d + '\\' : d
}
const baseName = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p

export class TransferQueue {
  private jobs: Job[] = []
  private maxParallel = 2
  private autoRetry = 3
  private tempName = true
  private compress = false
  private pausedAll = false

  constructor(private readonly deps: QueueDeps) {}

  setLimits(limits: { maxParallel: number; autoRetry: number; tempName?: boolean; compress?: boolean }): void {
    this.tempName = limits.tempName !== false
    this.compress = limits.compress === true
    this.maxParallel = Math.max(1, Math.min(16, Math.floor(limits.maxParallel) || 1))
    this.autoRetry = Math.max(0, Math.min(10, Math.floor(limits.autoRetry)))
    for (const j of this.jobs) if (!FINISHED.includes(j.item.state)) j.item.maxAttempts = this.autoRetry + 1
    this.pump()
  }

  list(): QueueItem[] {
    return this.jobs.map((j) => ({ ...j.item }))
  }

  add(req: TransferRequest, opts: AddOptions = {}): { id: string; done: Promise<CopyResult | null> } {
    if (!req.destDir.trim()) throw new Error('Apri una cartella prima di incollare o trascinare qui')
    if (!req.paths.length) throw new Error('Nessun file da trasferire')
    const id = randomUUID()
    const direction: QueueItem['direction'] =
      req.source.kind === 'local' ? (req.target.kind === 'local' ? 'local' : 'up') : req.target.kind === 'local' ? 'down' : 'remote'
    const what = req.paths.length === 1 ? `"${baseName(req.paths[0])}"` : `${req.paths.length} elementi`
    const refresh = [{ ref: req.target, path: req.destDir }]
    if (req.move) {
      for (const p of new Set(req.paths.map((x) => parentOfPath(req.source, x)))) {
        if (!sameRef(req.source, req.target) || p !== req.destDir) refresh.push({ ref: req.source, path: p })
      }
    }
    let settle!: (r: CopyResult | null) => void
    const done = new Promise<CopyResult | null>((r) => (settle = r))
    const resume = newResumeState()
    if (opts.conflict) resume.applyAll = opts.conflict
    const job: Job = {
      req,
      opts,
      resume,
      done,
      settle,
      speedSample: { t: 0, bytes: 0 },
      lastEmit: 0,
      item: {
        id,
        title: opts.title ?? `${req.move ? 'Sposta' : 'Copia'} ${what}`,
        direction,
        move: req.move,
        sourceLabel: this.deps.label(req.source),
        targetLabel: this.deps.label(req.target),
        destDir: req.destDir,
        state: this.pausedAll ? 'paused' : 'queued',
        bytesDone: 0,
        bytesTotal: 0,
        filesDone: 0,
        filesTotal: 0,
        speed: 0,
        attempt: 0,
        maxAttempts: this.autoRetry + 1,
        errors: [],
        skipped: 0,
        refresh
      }
    }
    this.jobs.push(job)
    this.emit(job, true)
    this.pump()
    return { id, done }
  }

  /**
   * Shows in the queue a copy that another program does (Explorer reading the virtual files pasted or
   * dropped there): it runs outside the queue (no slot, pause or retry), the caller reports its progress.
   */
  track(o: TrackOptions): ExternalTransfer {
    let settle!: (r: CopyResult | null) => void
    const done = new Promise<CopyResult | null>((r) => (settle = r))
    const job: Job = {
      req: { source: { kind: 'local' }, target: { kind: 'local' }, paths: [], destDir: o.destDir, move: false },
      opts: {},
      resume: newResumeState(),
      done,
      settle,
      speedSample: { t: 0, bytes: 0 },
      lastEmit: 0,
      cancelExternal: o.onCancel,
      item: {
        id: randomUUID(),
        title: o.title,
        direction: o.direction,
        move: false,
        sourceLabel: this.deps.label(o.source),
        targetLabel: o.targetLabel,
        destDir: o.destDir,
        state: 'running',
        bytesDone: 0,
        bytesTotal: o.bytesTotal,
        filesDone: 0,
        filesTotal: o.filesTotal,
        speed: 0,
        attempt: 1,
        maxAttempts: 1,
        errors: [],
        skipped: 0,
        refresh: [],
        external: true
      }
    }
    this.jobs.push(job)
    this.emit(job, true)
    const isFinished = (): boolean => FINISHED.includes(job.item.state)
    return {
      id: job.item.id,
      progress: (p) => {
        if (isFinished()) return
        this.onProgress(job, { bytesDone: p.bytesDone, bytesTotal: o.bytesTotal, filesDone: p.filesDone, filesTotal: o.filesTotal, current: p.current } as CopyProgress)
      },
      finish: (state, error) => {
        if (isFinished()) return
        job.item.error = error
        if (state === 'done') Object.assign(job.item, { bytesDone: o.bytesTotal, filesDone: o.filesTotal })
        this.finish(job, state, null)
      },
      get finished() {
        return isFinished()
      }
    }
  }

  /** Resolves when nothing is queued or running (tests, shutdown). */
  async whenIdle(): Promise<void> {
    while (this.jobs.some((j) => ['queued', 'running', 'retrying'].includes(j.item.state))) {
      await Promise.race(this.jobs.filter((j) => !FINISHED.includes(j.item.state)).map((j) => j.done))
      await new Promise((r) => setImmediate(r))
    }
  }

  action(id: string, action: 'pause' | 'resume' | 'cancel' | 'retry' | 'up' | 'down' | 'remove'): void {
    const job = this.jobs.find((j) => j.item.id === id)
    if (!job) return
    const s = job.item.state
    if (job.item.external) {
      if (action === 'cancel' && !FINISHED.includes(s)) {
        job.cancelExternal?.()
        this.finish(job, 'cancelled', null)
      } else if (action === 'remove' && FINISHED.includes(s)) {
        this.jobs = this.jobs.filter((x) => x !== job)
        this.deps.emitRemoved([id])
      }
      return
    }
    switch (action) {
      case 'pause':
        if (s === 'running') {
          job.stopIntent = 'pause'
          job.ac?.abort(PAUSE_REASON)
        } else if (s === 'queued' || s === 'retrying') {
          clearTimeout(job.retryTimer)
          this.setState(job, 'paused')
        }
        break
      case 'resume':
        if (s === 'paused') this.setState(job, 'queued')
        break
      case 'retry':
        if (s === 'error' || s === 'cancelled' || s === 'retrying') {
          clearTimeout(job.retryTimer)
          if (s === 'cancelled') job.resume = newResumeState()
          job.item.attempt = 0
          job.item.error = undefined
          this.setState(job, 'queued')
        }
        break
      case 'cancel':
        if (s === 'running') {
          job.stopIntent = 'cancel'
          job.ac?.abort('cancel')
        } else if (!FINISHED.includes(s)) {
          clearTimeout(job.retryTimer)
          this.finish(job, 'cancelled', null)
          void this.cleanupPartials(job)
        }
        break
      case 'up':
      case 'down': {
        const i = this.jobs.indexOf(job)
        const j = action === 'up' ? i - 1 : i + 1
        if (j < 0 || j >= this.jobs.length) return
        ;[this.jobs[i], this.jobs[j]] = [this.jobs[j], this.jobs[i]]
        // re-emit everything so the renderer can follow the order
        this.jobs.forEach((x) => this.emit(x, true))
        break
      }
      case 'remove':
        if (FINISHED.includes(s)) {
          this.jobs = this.jobs.filter((x) => x !== job)
          this.deps.emitRemoved([id])
        }
        break
    }
    this.pump()
  }

  pauseAll(paused: boolean): void {
    this.pausedAll = paused
    for (const j of this.jobs) this.action(j.item.id, paused ? 'pause' : 'resume')
  }

  clearFinished(): void {
    const gone = this.jobs.filter((j) => FINISHED.includes(j.item.state)).map((j) => j.item.id)
    this.jobs = this.jobs.filter((j) => !FINISHED.includes(j.item.state))
    if (gone.length) this.deps.emitRemoved(gone)
  }

  private pump(): void {
    let running = this.jobs.filter((j) => j.item.state === 'running' && !j.item.external).length
    for (const job of this.jobs) {
      if (running >= this.maxParallel) break
      if (job.item.state !== 'queued') continue
      running++
      void this.run(job)
    }
  }

  private setState(job: Job, state: QueueState): void {
    job.item.state = state
    if (state !== 'running') job.item.speed = 0
    this.emit(job, true)
  }

  private emit(job: Job, force = false): void {
    const now = Date.now()
    if (!force && now - job.lastEmit < 200) return
    job.lastEmit = now
    this.deps.emit({ ...job.item })
  }

  private finish(job: Job, state: QueueState, result: CopyResult | null): void {
    this.setState(job, state)
    job.settle(result)
  }

  private onProgress(job: Job, p: CopyProgress): void {
    const now = Date.now()
    const s = job.speedSample
    if (now - s.t >= 500) {
      if (s.t > 0 && p.bytesDone >= s.bytes) {
        const inst = ((p.bytesDone - s.bytes) * 1000) / (now - s.t)
        job.item.speed = job.item.speed ? job.item.speed * 0.6 + inst * 0.4 : inst
      }
      job.speedSample = { t: now, bytes: p.bytesDone }
    }
    Object.assign(job.item, { bytesDone: p.bytesDone, bytesTotal: p.bytesTotal, filesDone: p.filesDone, filesTotal: p.filesTotal, current: p.current })
    this.emit(job)
  }

  private async run(job: Job): Promise<void> {
    job.item.attempt++
    job.item.error = undefined
    job.item.retryAt = undefined
    job.stopIntent = undefined
    job.ac = new AbortController()
    job.speedSample = { t: 0, bytes: 0 }
    this.setState(job, 'running')

    const leases: EndpointLease[] = []
    let broken = false
    let result: CopyResult | null = null
    let failure: unknown = null
    const signal = job.ac.signal
    try {
      const src = await this.deps.lease(job.req.source)
      leases.push(src)
      const dst = sameRef(job.req.source, job.req.target) ? src : await this.deps.lease(job.req.target)
      if (dst !== src) leases.push(dst)
      job.item.via = [src, dst].find((l) => l.via)?.via
      result = await copyItems(
        { source: src.endpoint, paths: job.req.paths, target: dst.endpoint, destDir: job.req.destDir, move: job.req.move },
        {
          signal: job.ac.signal,
          resume: job.resume,
          tempName: this.tempName,
          compress: this.compress,
          onProgress: (p) => this.onProgress(job, p),
          onConflict: (q: ConflictQuestion) =>
            this.deps.askConflict({ ...q, sourceLabel: job.item.sourceLabel, targetLabel: job.item.targetLabel })
        }
      )
    } catch (e) {
      failure = e
    } finally {
      broken = failure !== null ? isTransientError(failure) : !!result?.errors.some((x) => x.transient)
      for (const l of leases) l.release(broken)
      job.ac = undefined
    }

    // A pause/cancel that arrived after the copy had already finished changes nothing.
    if (failure instanceof CopyCancelledError || (failure !== null && signal.aborted)) {
      if (job.stopIntent === 'pause') this.setState(job, 'paused')
      else {
        this.finish(job, 'cancelled', null)
        void this.cleanupPartials(job)
      }
      return this.pump()
    }

    if (result) {
      job.item.errors = result.errors.map(({ path, message }) => ({ path, message }))
      job.item.skipped = result.skipped
    }
    const transient = failure !== null ? isTransientError(failure) : !!result?.errors.some((x) => x.transient)
    const failed = failure !== null || (result?.errors.length ?? 0) > 0
    if (!failed) {
      try {
        await job.opts.onDone?.(result!)
      } catch (e) {
        job.item.error = (e as Error).message
        this.finish(job, 'error', result)
        return this.pump()
      }
      this.finish(job, 'done', result)
      return this.pump()
    }

    job.item.error = failure ? (failure as Error).message : `${result!.errors.length} elementi non trasferiti`
    if (transient && job.item.attempt < job.item.maxAttempts) {
      const delays = this.deps.retryDelays ?? [2000, 5000, 15000]
      const delay = delays[Math.min(job.item.attempt - 1, delays.length - 1)]
      job.item.retryAt = Date.now() + delay
      this.setState(job, 'retrying')
      job.retryTimer = setTimeout(() => {
        if (job.item.state === 'retrying') this.setState(job, 'queued')
        this.pump()
      }, delay)
    } else {
      this.finish(job, 'error', result)
    }
    this.pump()
  }

  /** A cancelled job must not leave `.wbpart` files behind. */
  private async cleanupPartials(job: Job): Promise<void> {
    if (!job.resume.partials.size) return
    try {
      const lease = await this.deps.lease(job.req.target)
      try {
        for (const p of job.resume.partials) await lease.endpoint.fs.delete([p]).catch(() => undefined)
        job.resume.partials.clear()
      } finally {
        lease.release()
      }
    } catch {
      // target gone (session closed): nothing we can do
    }
  }
}
