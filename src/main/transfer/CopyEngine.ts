// Copy/move between any two file systems (local<->remote, remote<->remote, local<->local).
// Same-server remote pastes run `cp -a` / `mv` on the server; everything else is streamed
// file by file through this process (cross-server copies never touch the local disk).
import { once } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FileEntry } from '@shared/ipc'
import { decideConflict, isSameOrInside, remoteCopyCommand, uniqueName, type ConflictAction } from '@shared/clipboard'
import { mapLimit, type FileSystem } from '../fs/FileSystem'
import { downloadCompressed } from './compressedDownload'

export interface Endpoint {
  fs: FileSystem
  /** Identifies the machine+user ("user@host:port") for remote; 'local' for this PC. */
  host: string
  /** Runs a command on the server (remote endpoints only). */
  exec?: (command: string) => Promise<{ stdout: string; stderr: string; code: number | null }>
  /** Runs a command and streams its output (remote endpoints only): compressed folder downloads. */
  execStream?: (command: string) => Promise<{ stdout: Readable; done: Promise<{ code: number | null; stderr: string }>; close(): void }>
}

export interface ConflictQuestion {
  name: string
  source: { path: string; size: number; mtime: number; dir: boolean }
  target: { path: string; size: number; mtime: number; dir: boolean }
}
export type ConflictReply = { action: ConflictAction; applyToAll: boolean } | null

export interface CopyProgress {
  bytesDone: number
  bytesTotal: number
  filesDone: number
  filesTotal: number
  current?: string
}

export interface CopyRequest {
  source: Endpoint
  paths: string[]
  target: Endpoint
  destDir: string
  move: boolean
}

export type Placement = { dst: string; mode: 'new' | 'overwrite-file' | 'merge-dir' }

/**
 * Remembered between attempts of the same queue job (pause/resume, auto-retry), so a new attempt
 * skips finished files, resumes partial ones and never asks the same conflict question twice.
 */
export interface ResumeState {
  /** Source path -> where it goes (null = skipped). Top-level items and conflict-resolved files. */
  placed: Map<string, Placement | null>
  /** Source files (or top-level items copied server-side) already completed. */
  done: Set<string>
  applyAll: ConflictAction | null
  /** `.wbpart` files left on the target by a paused/failed attempt (deleted if the job is cancelled). */
  partials: Set<string>
}
export const newResumeState = (): ResumeState => ({ placed: new Map(), done: new Set(), applyAll: null, partials: new Set() })

/** Abort reason meaning "pause": keep partial files so the next attempt resumes them. */
export const PAUSE_REASON = 'pause'

export interface CopyHooks {
  /** Asked once per conflicting file unless the user picked "apply to all". null cancels everything. */
  onConflict: (q: ConflictQuestion) => Promise<ConflictReply>
  onProgress?: (p: CopyProgress) => void
  signal?: AbortSignal
  /** Enables resuming: partial files are kept on errors/pause and continued next time. */
  resume?: ResumeState
  /**
   * Write to `<name>.wbpart` and rename when complete (default). false = write straight to the final
   * name (for servers/apps that dislike renames); no resume, and an interrupted file is deleted.
   */
  tempName?: boolean
  /**
   * Downloads of new folders travel compressed: `tar -cz` on the server, extracted here while it arrives.
   * Falls back to the normal transfer if the server can't (no shell or no tar).
   */
  compress?: boolean
}

export interface CopyResult {
  copied: number
  skipped: number
  /** Final destination paths of the top-level items. */
  targets: string[]
  /** Items that could not be copied, with the reason. `transient` = worth retrying (network trouble). */
  errors: { path: string; message: string; transient?: boolean }[]
}

export class CopyCancelledError extends Error {
  constructor() {
    super('Operazione annullata')
    this.name = 'CopyCancelledError'
  }
}

/** A problem a retry can't fix (copying a folder into itself, file vs folder, ...). */
export class PermanentCopyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PermanentCopyError'
  }
}

const PERMANENT_ERRNO = new Set(['ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'EISDIR', 'ENOTDIR', 'ENOSPC', 'EROFS', 'ENAMETOOLONG', 'EINVAL'])

/**
 * True for failures that may go away by trying again: dropped connections, timeouts, closed channels.
 * SFTP status errors (no such file = 2, permission denied = 3, failure = 4, ...) and local errno codes
 * like ENOENT/EACCES/ENOSPC are permanent.
 */
export function isTransientError(e: unknown): boolean {
  if (e instanceof PermanentCopyError || e instanceof CopyCancelledError) return false
  const err = e as { code?: unknown; message?: string; level?: string }
  if (typeof err.code === 'number') return false // SFTP status code from the server
  if (typeof err.code === 'string' && PERMANENT_ERRNO.has(err.code)) return false
  if (err.level === 'client-socket' || err.level === 'client-timeout') return true
  if (typeof err.code === 'string' && /^(ECONN|ETIMEDOUT|EPIPE|ENOTCONN|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN)/.test(err.code)) return true
  return /not connected|no response|channel.*clos|connection.*(lost|lose|clos|reset)|socket|timed? ?out|unable to start subsystem|ECONNRESET/i.test(err.message ?? '')
}

/** Suffix of partial uploads: written under a temp name, renamed when complete. */
export const PART_SUFFIX = '.wbpart'

const isDir = (e: FileEntry): boolean => e.type === 'dir' || e.targetType === 'dir'
const join = (fs: FileSystem, dir: string, name: string): string =>
  fs.separator === '/' ? (dir.endsWith('/') ? dir + name : `${dir}/${name}`) : dir.replace(/[\\/]+$/, '') + '\\' + name
const parentOf = (fs: FileSystem, p: string): string => {
  const t = p.replace(/[\\/]+$/, '')
  const i = Math.max(t.lastIndexOf('/'), fs.separator === '\\' ? t.lastIndexOf('\\') : -1)
  if (i < 0) return t
  if (i === 0) return '/'
  const d = t.slice(0, i)
  return /^[a-zA-Z]:$/.test(d) ? d + '\\' : d
}
const samePath = (fs: FileSystem, a: string, b: string): boolean =>
  fs.separator === '\\' ? a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase() : a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

async function statOrNull(fs: FileSystem, path: string): Promise<FileEntry | null> {
  try {
    return await fs.stat(path)
  } catch {
    return null
  }
}

interface FilePlan {
  src: FileEntry
  dst: string
  /** Index of the top-level item this file belongs to. */
  top: number
  /** Destination folder was created by us: no need to check for conflicts. */
  fresh: boolean
}

/**
 * Serializes conflict questions and remembers "apply to all".
 */
class ConflictGate {
  private chain: Promise<unknown> = Promise.resolve()
  constructor(
    private readonly ask: CopyHooks['onConflict'],
    private readonly state: { applyAll: ConflictAction | null }
  ) {}

  resolve(q: ConflictQuestion): Promise<'overwrite' | 'skip' | 'rename'> {
    const run = async (): Promise<'overwrite' | 'skip' | 'rename'> => {
      let action = this.state.applyAll
      if (!action) {
        const reply = await this.ask(q)
        if (!reply) throw new CopyCancelledError()
        action = reply.action
        if (reply.applyToAll) this.state.applyAll = action
      }
      return decideConflict(action, q.source, q.target)
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }
}

export async function copyItems(req: CopyRequest, hooks: CopyHooks): Promise<CopyResult> {
  const { source, target, destDir, move } = req
  const result: CopyResult = { copied: 0, skipped: 0, targets: [], errors: [] }
  const rs = hooks.resume ?? newResumeState() // a throwaway state when the caller doesn't resume
  const gate = new ConflictGate(hooks.onConflict, rs)
  const checkAbort = (): void => {
    if (hooks.signal?.aborted) throw new CopyCancelledError()
  }
  const sameHost = source.host === target.host
  const sameFsSemantics = sameHost && source.fs.separator === target.fs.separator

  // Top-level entries
  const tops: FileEntry[] = []
  for (const p of req.paths) {
    checkAbort()
    if (rs.done.has(p)) {
      // completed by an earlier attempt (for a move it may not even exist any more)
      result.copied++
      const pl = rs.placed.get(p)
      if (pl) result.targets.push(pl.dst)
      continue
    }
    tops.push(await source.fs.stat(p))
  }
  if (sameFsSemantics) {
    for (const t of tops) {
      if (isDir(t) && isSameOrInside(t.path, destDir, target.fs.separator)) {
        throw new PermanentCopyError(`Impossibile copiare "${t.name}" dentro se stessa`)
      }
    }
  }

  const destListing = await target.fs.list(destDir)
  const taken = new Set(destListing.entries.map((e) => e.name))
  const ci = target.fs.separator === '\\'
  const existing = new Map(destListing.entries.map((e) => [ci ? e.name.toLowerCase() : e.name, e]))
  const findExisting = (name: string): FileEntry | undefined => existing.get(ci ? name.toLowerCase() : name)

  /** Decides where a top-level item goes (once per job, even across attempts). null = skip. */
  const placeTop = async (t: FileEntry): Promise<Placement | null> => {
    if (rs.placed.has(t.path)) return rs.placed.get(t.path)!
    const p = await placeTopNow(t)
    rs.placed.set(t.path, p)
    return p
  }
  const placeTopNow = async (t: FileEntry): Promise<Placement | null> => {
    const sameLocation = sameFsSemantics && samePath(target.fs, parentOf(source.fs, t.path), destDir)
    if (sameLocation) {
      if (move) return null // moving into the folder it is already in: nothing to do
      const name = uniqueName(t.name, taken, ci) // Ctrl+C, Ctrl+V in the same folder = duplicate
      taken.add(name)
      return { dst: join(target.fs, destDir, name), mode: 'new' }
    }
    const ex = findExisting(t.name)
    if (!ex) {
      taken.add(t.name)
      return { dst: join(target.fs, destDir, t.name), mode: 'new' }
    }
    if (isDir(t) && isDir(ex)) return { dst: ex.path, mode: 'merge-dir' }
    const decision = await gate.resolve({
      name: t.name,
      source: { path: t.path, size: t.size, mtime: t.mtime, dir: isDir(t) },
      target: { path: ex.path, size: ex.size, mtime: ex.mtime, dir: isDir(ex) }
    })
    if (decision === 'skip') return null
    if (decision === 'rename') {
      const name = uniqueName(t.name, taken, ci)
      taken.add(name)
      return { dst: join(target.fs, destDir, name), mode: 'new' }
    }
    if (isDir(t) !== isDir(ex)) throw new PermanentCopyError(`"${t.name}": non si può sovrascrivere ${isDir(ex) ? 'una cartella con un file' : 'un file con una cartella'}`)
    return { dst: ex.path, mode: 'overwrite-file' }
  }

  // ---- Fast path: same server, run cp/mv there --------------------------------------------------
  if (sameHost && source.exec && target.fs.separator === '/') {
    const done: number[] = []
    let unsupported = false
    for (let i = 0; i < tops.length && !unsupported; i++) {
      checkAbort()
      const t = tops[i]
      hooks.onProgress?.({ bytesDone: 0, bytesTotal: 0, filesDone: i, filesTotal: tops.length, current: t.name })
      const place = await placeTop(t)
      if (!place) {
        result.skipped++
        done.push(i)
        continue
      }
      const cmd = remoteCopyCommand(move ? 'move' : 'copy', t.path, place.dst, place.mode)
      const r = await source.exec(cmd)
      if (r.code === 127) {
        unsupported = true // no shell/coreutils (SFTP-only account): fall back to streaming
        break
      }
      if (r.code !== 0) result.errors.push({ path: t.path, message: r.stderr.trim() || `exit ${r.code}` })
      else {
        result.copied++
        result.targets.push(place.dst)
        rs.done.add(t.path)
      }
      done.push(i)
    }
    if (!unsupported) {
      hooks.onProgress?.({ bytesDone: 0, bytesTotal: 0, filesDone: tops.length, filesTotal: tops.length })
      return result
    }
    // continue with the remaining items by streaming
    for (const i of done.reverse()) tops.splice(i, 1)
  }

  // ---- Same machine move: rename -----------------------------------------------------------------
  const pending: { top: FileEntry; dst: string; mode: 'new' | 'overwrite-file' | 'merge-dir' }[] = []
  for (const t of tops) {
    checkAbort()
    const place = await placeTop(t)
    if (!place) {
      result.skipped++
      continue
    }
    if (move && sameFsSemantics && place.mode === 'new') {
      try {
        await source.fs.rename(t.path, place.dst)
        result.copied++
        result.targets.push(place.dst)
        rs.done.add(t.path)
        continue
      } catch {
        // different volume (EXDEV) or server refused: copy then delete
      }
    }
    pending.push({ top: t, ...place })
  }
  if (!pending.length) return result

  // ---- Streaming: expand folders, then copy files -------------------------------------------------
  const files: FilePlan[] = []
  const dirsToMake: { path: string; fresh: boolean }[] = []
  const incomplete = new Set<number>() // top-level items with something skipped/failed: never delete on move

  const progress: CopyProgress = { bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0 }
  let lastEmit = 0
  const emit = (force = false): void => {
    const now = Date.now()
    if (!force && now - lastEmit < 100) return
    lastEmit = now
    hooks.onProgress?.({ ...progress })
  }

  // ---- Compressed download of new folders (tar.gz streamed from the server) ------------------------
  const compressed = new Set<number>()
  if (hooks.compress && source.execStream && source.fs.separator === '/' && target.host === 'local') {
    for (let i = 0; i < pending.length; i++) {
      const { top, dst, mode } = pending[i]
      if (!isDir(top) || mode !== 'new' || rs.done.has(top.path)) continue
      checkAbort()
      const r = await downloadCompressed(source, top.path, dst, { signal: hooks.signal, tempName: hooks.tempName, progress, emit }).catch(
        (e: unknown) => {
          throw hooks.signal?.aborted ? new CopyCancelledError() : e
        }
      )
      if (r === 'unsupported') continue // normal transfer below
      compressed.add(i)
      if (r.errors.length || r.skipped) incomplete.add(i)
      result.errors.push(...r.errors)
      result.skipped += r.skipped
    }
  }

  const walk = async (dir: FileEntry, dstDir: string, top: number, fresh: boolean): Promise<void> => {
    checkAbort()
    const listing = await source.fs.list(dir.path)
    const children = fresh ? new Map<string, FileEntry>() : await target.fs.list(dstDir).then(
      (l) => new Map(l.entries.map((e) => [ci ? e.name.toLowerCase() : e.name, e])),
      () => new Map<string, FileEntry>()
    )
    for (const e of listing.entries) {
      const dst = join(target.fs, dstDir, e.name)
      if (e.type === 'link' && e.targetType === 'dir') {
        // never follow nested folder links (loops, surprises); the top-level item may be one
        incomplete.add(top)
        result.skipped++
        continue
      }
      if (e.type === 'link' && e.targetType === 'broken') {
        incomplete.add(top)
        result.errors.push({ path: e.path, message: 'collegamento interrotto' })
        continue
      }
      if (e.type === 'other') {
        incomplete.add(top)
        result.skipped++
        continue
      }
      if (isDir(e)) {
        const ex = children.get(ci ? e.name.toLowerCase() : e.name)
        const childFresh = !ex
        if (ex && !isDir(ex)) {
          incomplete.add(top)
          result.errors.push({ path: e.path, message: `"${e.name}" esiste già come file` })
          continue
        }
        if (childFresh) dirsToMake.push({ path: dst, fresh: true })
        await walk(e, dst, top, childFresh)
      } else {
        files.push({ src: e, dst, top, fresh })
      }
    }
  }

  for (let i = 0; i < pending.length; i++) {
    const { top, dst, mode } = pending[i]
    if (compressed.has(i)) continue
    if (isDir(top)) {
      if (mode === 'new') dirsToMake.push({ path: dst, fresh: true })
      await walk(top, dst, i, mode === 'new')
    } else {
      // top-level conflict already resolved by placeTop: treat as fresh
      files.push({ src: top, dst, top: i, fresh: true })
    }
  }

  progress.bytesTotal += files.reduce((n, f) => n + f.src.size, 0)
  progress.filesTotal += files.length
  emit(true)

  for (const d of dirsToMake) {
    checkAbort()
    await target.fs.mkdir(d.path).catch(async (e) => {
      const ex = await statOrNull(target.fs, d.path)
      if (!ex || !isDir(ex)) throw e
    })
  }

  const skipFile = (f: FilePlan): void => {
    incomplete.add(f.top)
    result.skipped++
    progress.bytesTotal -= f.src.size
    progress.filesTotal--
    emit()
  }

  await mapLimit(files, 3, async (f) => {
    checkAbort()
    if (rs.done.has(f.src.path)) {
      // finished by an earlier attempt
      progress.bytesDone += f.src.size
      progress.filesDone++
      if (f.top >= 0 && pending[f.top] && !isDir(pending[f.top].top)) result.targets.push(f.dst)
      return emit()
    }
    let dst = f.dst
    const decided = rs.placed.get(f.src.path)
    if (decided === null) return skipFile(f)
    if (decided) dst = decided.dst
    else if (!f.fresh) {
      const ex = await statOrNull(target.fs, dst)
      if (ex) {
        if (isDir(ex)) {
          incomplete.add(f.top)
          result.errors.push({ path: f.src.path, message: `"${f.src.name}" esiste già come cartella` })
          return
        }
        const decision = await gate.resolve({
          name: f.src.name,
          source: { path: f.src.path, size: f.src.size, mtime: f.src.mtime, dir: false },
          target: { path: ex.path, size: ex.size, mtime: ex.mtime, dir: false }
        })
        if (decision === 'skip') {
          rs.placed.set(f.src.path, null)
          return skipFile(f)
        }
        if (decision === 'rename') {
          const dir = parentOf(target.fs, dst)
          const names = (await target.fs.list(dir)).entries.map((e) => e.name)
          dst = join(target.fs, dir, uniqueName(f.src.name, names, ci))
        }
        rs.placed.set(f.src.path, { dst, mode: decision === 'rename' ? 'new' : 'overwrite-file' })
      }
    }
    progress.current = f.src.name
    emit()
    try {
      const tempName = hooks.tempName !== false
      if (tempName) rs.partials.add(dst + PART_SUFFIX)
      const onBytes = (n: number): void => {
        progress.bytesDone += n
        emit()
      }
      if (tempName) await copyFile(source.fs, f.src, target.fs, dst, hooks.signal, !!hooks.resume, onBytes)
      else await copyFileDirect(source.fs, f.src, target.fs, dst, hooks.signal, onBytes)
      rs.partials.delete(dst + PART_SUFFIX)
      rs.done.add(f.src.path)
      progress.filesDone++
      if (f.top >= 0 && pending[f.top] && !isDir(pending[f.top].top)) result.targets.push(dst)
    } catch (e) {
      if (e instanceof CopyCancelledError || hooks.signal?.aborted) throw new CopyCancelledError()
      incomplete.add(f.top)
      result.errors.push({ path: f.src.path, message: (e as Error).message, transient: isTransientError(e) })
    }
    emit()
  })

  for (let i = 0; i < pending.length; i++) {
    const p = pending[i]
    if (isDir(p.top)) result.targets.push(p.dst)
    if (incomplete.has(i)) continue
    result.copied++
    rs.done.add(p.top.path)
    if (move) {
      try {
        await source.fs.delete([p.top.path])
      } catch (e) {
        result.errors.push({ path: p.top.path, message: `copiato ma non eliminato: ${(e as Error).message}` })
      }
    }
  }
  emit(true)
  return result
}

/**
 * Streams one file to `<dst>.wbpart`, then renames it over `dst` and restores the mtime.
 * A failed or cancelled copy never leaves a half-written file under the real name.
 * With `resume`, an existing `.wbpart` is continued from its size, and a pause or an error
 * keeps it for the next attempt (only an explicit cancel deletes it).
 */
async function copyFile(
  from: FileSystem,
  src: FileEntry,
  to: FileSystem,
  dst: string,
  signal: AbortSignal | undefined,
  resume: boolean,
  onBytes: (n: number) => void
): Promise<void> {
  const tmp = dst + PART_SUFFIX
  let read: Readable | undefined
  let write: Writable | undefined
  try {
    let start = 0
    if (resume) {
      const part = await statOrNull(to, tmp)
      if (part && part.type === 'file' && part.size > 0 && part.size <= src.size) start = part.size
    }
    read = await from.readStream(src.path, start)
    write = start > 0 ? await to.writeStream(tmp, 'r+', start) : await to.writeStream(tmp, 'w')
    if (start > 0) onBytes(start)
    // errors surface through pipeline; this only waits for the remote handle to be closed
    const closed = once(write, 'close').catch(() => undefined)
    read.on('data', (chunk: Buffer) => onBytes(chunk.length))
    await pipeline(read, write, { signal })
    await closed
  } catch (e) {
    read?.destroy()
    write?.destroy()
    const keep = resume && (!signal?.aborted || signal.reason === PAUSE_REASON)
    if (!keep) await to.delete([tmp]).catch(() => undefined)
    if (signal?.aborted) throw new CopyCancelledError()
    throw e
  }
  if (await statOrNull(to, dst)) await to.delete([dst])
  await to.rename(tmp, dst)
  await finishFile(src, to, dst)
}

async function finishFile(src: FileEntry, to: FileSystem, dst: string): Promise<void> {
  await to.setMtime(dst, src.mtime).catch(() => undefined)
  if (src.mode !== undefined && to.separator === '/') await to.chmod([dst], src.mode & 0o7777, false).catch(() => undefined)
}

/** Without a temporary name: stream straight into `dst`; an interrupted copy is removed. */
async function copyFileDirect(
  from: FileSystem,
  src: FileEntry,
  to: FileSystem,
  dst: string,
  signal: AbortSignal | undefined,
  onBytes: (n: number) => void
): Promise<void> {
  let read: Readable | undefined
  let write: Writable | undefined
  try {
    read = await from.readStream(src.path, 0)
    write = await to.writeStream(dst, 'w')
    const closed = once(write, 'close').catch(() => undefined)
    read.on('data', (chunk: Buffer) => onBytes(chunk.length))
    await pipeline(read, write, { signal })
    await closed
  } catch (e) {
    read?.destroy()
    write?.destroy()
    await to.delete([dst]).catch(() => undefined)
    if (signal?.aborted) throw new CopyCancelledError()
    throw e
  }
  await finishFile(src, to, dst)
}

