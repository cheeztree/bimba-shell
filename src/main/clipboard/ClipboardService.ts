// Ctrl+C / Ctrl+X / Ctrl+V for files, WinSCP-style.
//
// An internal clipboard remembers what was copied (which file system, which paths, cut or copy).
// The Windows clipboard is kept in sync so the app plays well with Explorer:
//  - local files copied here are written as CF_HDROP (+ Preferred DropEffect), so Explorer can paste them;
//  - remote files are written as text (their paths) plus a private marker format;
//  - files copied in Explorer (CF_HDROP) are uploaded on Ctrl+V;
//  - a path copied as text opens that folder on Ctrl+V.
// The clipboard sequence number and the marker tell "still our copy" apart from "someone copied
// something else since". Pastes become items of the transfer queue.
// Remote -> Explorer (MVP): the remote files are first downloaded to a temp folder inside the portable
// data folder, then offered to Explorer as CF_HDROP. Virtual files (CFSTR_FILEDESCRIPTOR) come later.
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { ClipboardStatus, FsRef, PasteOutcome } from '@shared/ipc'
import { parseClipboardPath } from '@shared/clipboard'
import type { Endpoint } from '../transfer/CopyEngine'
import type { TransferQueue } from '../transfer/TransferQueue'
import type { NativeClipboard } from './nativeClipboard'

export interface ClipboardDeps {
  native: NativeClipboard
  readText(): string | Promise<string>
  writeText(text: string): void
  /** Browsing endpoint for a file system (used to size remote copies before staging). */
  endpoint(ref: FsRef): Endpoint
  queue: TransferQueue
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

export class ClipboardService {
  private clip: InternalClip | null = null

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
    const source: FsRef = src.kind === 'internal' ? src.clip.ref : { kind: 'local' }
    const paths = src.kind === 'internal' ? src.clip.paths : src.files
    const move = src.kind === 'internal' ? src.clip.move : src.move
    // After a cut the source will be gone: the clipboard must not paste it a second time.
    if (move && src.kind === 'internal') this.clip = null
    const { id } = this.deps.queue.add({ source, paths, target: destRef, destDir, move })
    return { kind: 'queued', jobId: id }
  }

  /**
   * Remote -> Explorer: downloads the copied remote files to the staging folder (as a queue item) and
   * puts them on the Windows clipboard as CF_HDROP. `auto` = the window lost focus: only small copies.
   * Resolves when the files are ready (or it was not possible / not needed).
   */
  async prepareExplorer(auto: boolean): Promise<void> {
    const clip = this.clip
    if (!clip || clip.ref.kind !== 'remote' || clip.staged || clip.move || !this.deps.native.loaded) return
    if (auto) {
      if (clip.autoChecked) return
      clip.autoChecked = true
    }
    if (!this.stillOurs(clip)) return // user copied something else meanwhile
    if (auto && !(await this.smallEnough(this.deps.endpoint(clip.ref), clip.paths))) return

    const dir = join(this.deps.stagingDir, clip.marker)
    await fs.mkdir(dir, { recursive: true })
    const { done } = this.deps.queue.add(
      { source: clip.ref, paths: clip.paths, target: { kind: 'local' }, destDir: dir, move: false },
      {
        title: 'Preparazione per Esplora file',
        conflict: 'overwrite',
        onDone: async () => {
          if (this.clip !== clip || !this.stillOurs(clip)) return
          const names = await fs.readdir(dir)
          if (this.deps.native.writeFiles(names.map((n) => join(dir, n)), false, clip.marker)) {
            clip.staged = true
            clip.seq = this.deps.native.sequence()
          } else {
            throw new Error(`Windows non permette di scrivere negli appunti (${this.deps.native.lastError ?? 'errore sconosciuto'})`)
          }
        }
      }
    )
    await done
  }

  private stillOurs(clip: InternalClip): boolean {
    const { native } = this.deps
    const seq = native.sequence()
    if (seq !== undefined && seq === clip.seq) return true
    const marker = native.readMarker()
    return marker === undefined || marker === clip.marker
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
}
