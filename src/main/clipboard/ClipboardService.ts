// Ctrl+C / Ctrl+X / Ctrl+V for files, WinSCP-style.
//
// An internal clipboard remembers what was copied (which file system, which paths, cut or copy).
// The Windows clipboard is kept in sync so the app plays well with Explorer:
//  - local files copied here are written as CF_HDROP (+ Preferred DropEffect), so Explorer can paste them;
//  - remote files are written as text (their paths) plus a private marker format;
//  - files copied in Explorer (CF_HDROP) are uploaded on Ctrl+V;
//  - a path copied as text opens that folder on Ctrl+V.
// The marker tells "still our copy" apart from "someone copied something else since".
// Remote -> Explorer (MVP): the remote files are first downloaded to a temp folder inside the portable
// data folder, then offered to Explorer as CF_HDROP. Virtual files (CFSTR_FILEDESCRIPTOR) come later.
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { ClipboardStatus, ConflictSide, FsRef, OperationProgress, PasteOutcome, PromptAnswer } from '@shared/ipc'
import { parseClipboardPath } from '@shared/clipboard'
import { copyItems, CopyCancelledError, type ConflictQuestion, type ConflictReply, type CopyProgress, type Endpoint } from '../transfer/CopyEngine'
import type { NativeClipboard } from './nativeClipboard'

export interface ClipboardDeps {
  native: NativeClipboard
  readText(): string | Promise<string>
  writeText(text: string): void
  /** Endpoint for a file system; throws if the session is gone. */
  endpoint(ref: FsRef): Endpoint
  label(ref: FsRef): string
  askConflict(req: { name: string; source: ConflictSide; target: ConflictSide; sourceLabel: string; targetLabel: string }): Promise<PromptAnswer>
  emitProgress(p: OperationProgress): void
  /** Folder for remote files staged for Explorer (inside the data folder: the app is portable). */
  stagingDir: string
}

interface InternalClip {
  ref: FsRef
  paths: string[]
  move: boolean
  marker: string
  /** Remote files already downloaded and offered to Explorer. */
  staged: boolean
  /** Auto-staging (on window blur) already considered for this copy. */
  autoChecked: boolean
  /** Clipboard sequence number right after our write: unchanged = nobody copied anything since. */
  seq: number | undefined
}

/** Remote copies up to this size are staged for Explorer automatically when the window loses focus. */
export const AUTO_STAGE_MAX_BYTES = 100 * 1024 * 1024
const AUTO_STAGE_MAX_ENTRIES = 5000

const sameRef = (a: FsRef, b: FsRef): boolean => a.kind === b.kind && (a.kind === 'local' || a.sessionId === (b as { sessionId: string }).sessionId)
const parentOf = (ref: FsRef, p: string): string => {
  if (ref.kind === 'remote') {
    const i = p.replace(/\/+$/, '').lastIndexOf('/')
    return i <= 0 ? '/' : p.slice(0, i)
  }
  const t = p.replace(/[\\/]+$/, '')
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'))
  const d = i < 0 ? t : t.slice(0, i)
  return /^[a-zA-Z]:$/.test(d) ? d + '\\' : d
}

export class ClipboardService {
  private clip: InternalClip | null = null
  private ops = new Map<string, AbortController>()

  constructor(private readonly deps: ClipboardDeps) {}

  /** Removes files staged by previous runs. */
  async cleanStaging(keep?: string): Promise<void> {
    const names = await fs.readdir(this.deps.stagingDir).catch(() => [] as string[])
    await Promise.all(names.filter((n) => n !== keep).map((n) => fs.rm(join(this.deps.stagingDir, n), { recursive: true, force: true }).catch(() => undefined)))
  }

  copy(ref: FsRef, paths: string[], move: boolean): void {
    if (!paths.length) return
    const marker = randomUUID()
    void this.cleanStaging()
    const { native } = this.deps
    // If Windows refuses the clipboard, the internal copy still works inside the app.
    if (ref.kind === 'local') native.writeFiles(paths, move, marker)
    else native.writeMarker(marker, paths.join('\n'))
    this.clip = { ref, paths: [...paths], move, marker, staged: false, autoChecked: false, seq: native.sequence() }
  }

  private resolveSource(): { kind: 'internal'; clip: InternalClip } | { kind: 'explorer'; files: string[]; move: boolean } | { kind: 'none' } {
    const { native } = this.deps
    const internal = this.clip
    const fallback = internal ? ({ kind: 'internal', clip: internal } as const) : ({ kind: 'none' } as const)
    if (!native.loaded) return fallback
    const seq = native.sequence()
    if (internal && seq !== undefined && seq === internal.seq) return { kind: 'internal', clip: internal }
    const marker = native.readMarker()
    if (marker === undefined) return fallback // clipboard not readable right now: trust our own copy
    if (internal && marker === internal.marker) return { kind: 'internal', clip: internal }
    const files = native.readFiles()
    if (files && files.files.length) return { kind: 'explorer', files: files.files, move: files.move }
    return { kind: 'none' } // someone copied something else after us
  }

  status(): ClipboardStatus {
    const src = this.resolveSource()
    const native = this.deps.native.loaded && this.deps.native.lastError === undefined
    if (src.kind === 'internal') return { source: 'internal', count: src.clip.paths.length, move: src.clip.move, native }
    if (src.kind === 'explorer') return { source: 'explorer', count: src.files.length, move: src.move, native }
    return { source: 'none', count: 0, move: false, native }
  }

  writeText(text: string): void {
    this.deps.writeText(text)
  }

  async paste(destRef: FsRef, destDir: string): Promise<PasteOutcome> {
    const src = this.resolveSource()
    if (src.kind === 'none') {
      const parsed = parseClipboardPath(await this.deps.readText())
      if (parsed) return { kind: 'navigate', target: parsed.kind, path: parsed.path }
      return { kind: 'empty' }
    }
    const srcRef: FsRef = src.kind === 'internal' ? src.clip.ref : { kind: 'local' }
    const paths = src.kind === 'internal' ? src.clip.paths : src.files
    const move = src.kind === 'internal' ? src.clip.move : src.move
    const refresh = [{ ref: destRef, path: destDir }]
    if (move) {
      for (const p of new Set(paths.map((x) => parentOf(srcRef, x)))) if (!sameRef(srcRef, destRef) || p !== destDir) refresh.push({ ref: srcRef, path: p })
    }

    const title = `${move ? 'Spostamento' : 'Copia'} di ${paths.length === 1 ? `"${paths[0].split(/[\\/]/).pop()}"` : `${paths.length} elementi`}`
    const r = await this.run(title, async (signal, progress) =>
      copyItems(
        { source: this.deps.endpoint(srcRef), paths, target: this.deps.endpoint(destRef), destDir, move },
        { signal, onProgress: progress, onConflict: (q) => this.conflict(q, srcRef, destRef) }
      )
    )
    if (r === 'cancelled') return { kind: 'cancelled', refresh }
    // After a cut, the source is gone: the clipboard must not paste it again.
    if (move && src.kind === 'internal' && this.clip === src.clip) this.clip = null
    return { kind: 'done', copied: r.copied, skipped: r.skipped, errors: r.errors, refresh }
  }

  /**
   * Remote -> Explorer: downloads the copied remote files to the staging folder and puts them on the
   * Windows clipboard as CF_HDROP. `auto` = triggered by the window losing focus: only small copies.
   */
  async prepareExplorer(auto: boolean): Promise<void> {
    const clip = this.clip
    if (!clip || clip.ref.kind !== 'remote' || clip.staged || clip.move || !this.deps.native.loaded) return
    if (auto) {
      if (clip.autoChecked) return
      clip.autoChecked = true
    }
    if (this.deps.native.readMarker() !== clip.marker) return // user copied something else meanwhile
    const source = this.deps.endpoint(clip.ref)
    if (auto && !(await this.smallEnough(source, clip.paths))) return

    const dir = join(this.deps.stagingDir, clip.marker)
    await fs.mkdir(dir, { recursive: true })
    const r = await this.run('Preparazione per Esplora file', (signal, progress) =>
      copyItems(
        { source, paths: clip.paths, target: this.deps.endpoint({ kind: 'local' }), destDir: dir, move: false },
        { signal, onProgress: progress, onConflict: async () => ({ action: 'overwrite', applyToAll: true }) }
      )
    )
    if (r === 'cancelled' || this.clip !== clip) return
    if (r.errors.length) throw new Error(`Download non completo: ${r.errors[0].message}`)
    if (this.deps.native.readMarker() !== clip.marker) return
    const names = await fs.readdir(dir)
    if (this.deps.native.writeFiles(names.map((n) => join(dir, n)), false, clip.marker)) {
      clip.staged = true
      clip.seq = this.deps.native.sequence()
    }
  }

  private async smallEnough(source: Endpoint, paths: string[]): Promise<boolean> {
    let bytes = 0
    let entries = 0
    const visit = async (path: string, isDirHint?: boolean): Promise<boolean> => {
      if (++entries > AUTO_STAGE_MAX_ENTRIES) return false
      const e = isDirHint === undefined ? await source.fs.stat(path) : null
      const dir = isDirHint ?? (e!.type === 'dir' || e!.targetType === 'dir')
      if (!dir) {
        bytes += e?.size ?? 0
        return bytes <= AUTO_STAGE_MAX_BYTES
      }
      const l = await source.fs.list(path)
      for (const c of l.entries) {
        if (c.type === 'link' && c.targetType === 'dir') continue
        if (c.type === 'dir') {
          if (!(await visit(c.path, true))) return false
        } else {
          bytes += c.size
          if (++entries > AUTO_STAGE_MAX_ENTRIES || bytes > AUTO_STAGE_MAX_BYTES) return false
        }
      }
      return true
    }
    try {
      for (const p of paths) if (!(await visit(p))) return false
      return true
    } catch {
      return false
    }
  }

  cancel(opId: string): void {
    this.ops.get(opId)?.abort()
  }

  private async conflict(q: ConflictQuestion, srcRef: FsRef, destRef: FsRef): Promise<ConflictReply> {
    const a = await this.deps.askConflict({
      name: q.name,
      source: q.source,
      target: q.target,
      sourceLabel: this.deps.label(srcRef),
      targetLabel: this.deps.label(destRef)
    })
    return a && a.kind === 'conflict' ? { action: a.action, applyToAll: a.applyToAll } : null
  }

  /** Runs an operation with progress events and cancellation. */
  private async run<T>(title: string, fn: (signal: AbortSignal, progress: (p: CopyProgress) => void) => Promise<T>): Promise<T | 'cancelled'> {
    const opId = randomUUID()
    const ac = new AbortController()
    this.ops.set(opId, ac)
    const started = Date.now()
    let last: CopyProgress = { bytesDone: 0, bytesTotal: 0, filesDone: 0, filesTotal: 0 }
    let speed = 0
    let sample = { t: started, bytes: 0 }
    const send = (state: OperationProgress['state'], error?: string): void =>
      this.deps.emitProgress({ opId, title, state, speed, error, ...last })
    try {
      const result = await fn(ac.signal, (p) => {
        const now = Date.now()
        if (now - sample.t >= 250) {
          const inst = ((p.bytesDone - sample.bytes) * 1000) / (now - sample.t)
          speed = speed ? speed * 0.7 + inst * 0.3 : inst
          sample = { t: now, bytes: p.bytesDone }
        }
        last = p
        send('running')
      })
      send('done')
      return result
    } catch (e) {
      if (e instanceof CopyCancelledError || ac.signal.aborted) {
        send('cancelled')
        return 'cancelled'
      }
      send('error', (e as Error).message)
      throw e
    } finally {
      this.ops.delete(opId)
    }
  }
}
