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
// Remote -> Explorer: right after Ctrl+C the remote files are offered as virtual files
// (CFSTR_FILEDESCRIPTOR / CFSTR_FILECONTENTS, see virtualFiles.ts): Ctrl+V in Explorer works at once and
// Explorer pulls the bytes over SFTP while it copies. Fallback (older addon, huge trees, names too long):
// download to a temp folder inside the data folder, then offer the files as CF_HDROP.
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { ClipboardStatus, FsRef, PasteOutcome } from '@shared/ipc'
import { parseClipboardPath } from '@shared/clipboard'
import type { Endpoint } from '../transfer/CopyEngine'
import type { ExternalTransfer, TransferQueue } from '../transfer/TransferQueue'
import type { DragResult, NativeClipboard, VirtualRequest } from './nativeClipboard'
import { buildVirtualItems, PrefetchReader, type RemoteFile, type VirtualItem } from './virtualFiles'

export interface ClipboardDeps {
  native: NativeClipboard
  readText(): string | Promise<string>
  writeText(text: string): void
  /** Browsing endpoint for a file system (used to size remote copies before staging). */
  endpoint(ref: FsRef): Endpoint
  queue: TransferQueue
  /** Folder for remote files staged for Explorer (inside the data folder: the app is portable). */
  stagingDir: string
  /** Opens a remote file for reading (virtual files for Explorer). */
  openRemote?(ref: FsRef, path: string): Promise<RemoteFile>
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
  /** Being / been offered to Explorer as virtual files: resolves true once on the clipboard. */
  virtual?: Promise<boolean>
}

/** An offer being copied by Explorer, shown as a queue item. */
interface OfferCopy {
  t: ExternalTransfer
  /** File index -> bytes read so far (highest end read). */
  got: Map<number, number>
  idle?: ReturnType<typeof setTimeout>
  cancelled: boolean
  /** Last read asked by Explorer (ms epoch). */
  lastRead: number
}

interface Offer {
  ref: FsRef
  items: VirtualItem[]
  paths: string[]
  copy?: OfferCopy
}

/** Explorer stopped reading before the end (cancelled, or files skipped in its conflict dialog). */
export const EXTERNAL_IDLE_MS = 20_000
/** After a cancel from the queue, reads stay refused until Explorer has been quiet this long. */
const CANCEL_HOLD_MS = 3000

/** Remote copies up to this size are staged for Explorer automatically when the window loses focus. */
export const AUTO_STAGE_MAX_BYTES = 100 * 1024 * 1024
const AUTO_STAGE_MAX_ENTRIES = 5000

export class ClipboardService {
  private clip: InternalClip | null = null
  /** Offers still readable by Explorer (a copy in progress keeps reading after the next Ctrl+C). */
  private offers = new Map<number, Offer>()
  private readers = new Map<string, Promise<PrefetchReader>>()
  private nextOffer = 1
  private selfTestWaiters: ((report: string) => void)[] = []

  constructor(private readonly deps: ClipboardDeps) {
    deps.native.virtual?.setHandler((r) => {
      if ('selftest' in r) this.selfTestWaiters.splice(0).forEach((w) => w(r.selftest))
      else if ('list' in r) void this.onList(r.req, r.offer)
      else void this.onVirtual(r)
    })
  }

  /** A drop target needs the files of a drag offer: listed only now (the drag started at once). */
  private async onList(req: number, id: number): Promise<void> {
    const v = this.deps.native.virtual!
    const offer = this.offers.get(id)
    try {
      const items = offer ? await buildVirtualItems(this.deps.endpoint(offer.ref).fs, offer.paths) : null
      if (offer && items) offer.items = items
      v.respondList?.(req, items && items.map(({ name, size, mtime, dir }) => ({ name, size, mtime, dir })))
    } catch (e) {
      console.warn('virtual drag list:', (e as Error).message)
      v.respondList?.(req, null)
    }
  }

  /** Remote files dragged out of the app can be dropped in Explorer (virtual files). */
  get canDragOut(): boolean {
    return !!this.deps.native.virtual?.startDrag && !!this.deps.openRemote
  }

  /**
   * Drags remote files out of the app as virtual files. The files are listed first (the drag itself
   * blocks this thread until the drop, so nothing can be listed during it); 'too-many' if they can't be
   * offered (too many entries, names too long). Must start while the mouse button is still down.
   */
  async startDrag(ref: FsRef, paths: string[]): Promise<DragResult | 'too-many'> {
    const v = this.deps.native.virtual
    if (ref.kind !== 'remote' || !paths.length || !v?.startDrag || !this.deps.openRemote) return { effect: 0, own: false }
    const items = await buildVirtualItems(this.deps.endpoint(ref).fs, paths)
    if (!items) return 'too-many'
    const id = this.addOffer({ ref, items, paths })
    return v.startDrag(id, randomUUID(), paths.join('\n'), items.map(({ name, size, mtime, dir }) => ({ name, size, mtime, dir })))
  }

  private addOffer(o: Offer): number {
    const id = this.nextOffer++
    this.offers.set(id, o)
    // Explorer may still be copying from an older offer in the background: keep the last ones
    for (const old of [...this.offers.keys()].filter((k) => k <= id - 30)) this.offers.delete(old)
    return id
  }

  /** Explorer reads (or releases) a virtual file. Never throws: it runs from the native callback. */
  private async onVirtual(r: VirtualRequest): Promise<void> {
    const key = `${r.offer}:${r.index}`
    if (r.close) {
      const rd = this.readers.get(key)
      this.readers.delete(key)
      void rd?.then((x) => x.close(), () => undefined)
      return
    }
    let copy: OfferCopy | undefined
    const v = this.deps.native.virtual!
    try {
      const offer = this.offers.get(r.offer)
      const item = offer?.items[r.index]
      if (!offer || !item || item.dir || !this.deps.openRemote) throw new Error('unknown virtual file')
      copy = this.copyOf(r.offer, offer)
      if (copy.cancelled) throw new Error('copy cancelled from the queue')
      let rd = this.readers.get(key)
      if (!rd) {
        rd = this.deps.openRemote(offer.ref, item.path).then((file) => new PrefetchReader(file, item.size))
        rd.catch(() => this.readers.delete(key))
        this.readers.set(key, rd)
      }
      const data = await (await rd).read(r.offset, r.length)
      v.respond(r.req, data)
      if (r.length > 0) this.copyProgress(offer, copy, r.index, r.offset + data.length)
    } catch (e) {
      console.warn('virtual file read:', (e as Error).message)
      v.respond(r.req, null)
      if (copy && !copy.cancelled && !copy.t.finished) {
        clearTimeout(copy.idle)
        copy.t.finish('error', (e as Error).message)
      }
    }
  }

  /** The queue item of Explorer's copy of an offer: a new one on the first read (and on each new paste). */
  private copyOf(id: number, offer: Offer): OfferCopy {
    const prev = offer.copy
    if (prev && !prev.t.finished) return (prev.lastRead = Date.now()), prev
    // cancelled from the queue: Explorer's reads keep failing until it gives up (no new item meanwhile)
    if (prev?.cancelled && Date.now() - prev.lastRead < CANCEL_HOLD_MS) return (prev.lastRead = Date.now()), prev
    const files = offer.items.filter((i) => !i.dir)
    const top = offer.paths.length === 1 ? `"${offer.items[0]?.name ?? offer.paths[0]}"` : `${offer.paths.length} elementi`
    const copy: OfferCopy = {
      got: new Map(),
      cancelled: false,
      lastRead: Date.now(),
      t: this.deps.queue.track({
        title: `Copia ${top} in Esplora risorse`,
        direction: 'down',
        source: offer.ref,
        targetLabel: 'Esplora risorse',
        destDir: 'Esplora risorse',
        bytesTotal: files.reduce((n, i) => n + i.size, 0),
        filesTotal: files.length,
        onCancel: () => {
          copy.cancelled = true
          clearTimeout(copy.idle)
          for (const [k, rd] of this.readers) {
            if (!k.startsWith(id + ':')) continue
            this.readers.delete(k)
            void rd.then((x) => x.close(), () => undefined)
          }
        }
      })
    }
    offer.copy = copy
    return copy
  }

  private copyProgress(offer: Offer, copy: OfferCopy, index: number, end: number): void {
    if (copy.t.finished) return
    copy.got.set(index, Math.max(copy.got.get(index) ?? 0, end))
    let bytesDone = 0
    let filesDone = 0
    offer.items.forEach((it, i) => {
      if (it.dir) return
      const g = Math.min(it.size, copy.got.get(i) ?? 0)
      bytesDone += g
      if (g >= it.size && (it.size > 0 || copy.got.has(i))) filesDone++
    })
    const total = offer.items.reduce((n, i) => n + (i.dir ? 0 : i.size), 0)
    clearTimeout(copy.idle)
    if (bytesDone >= total) return copy.t.finish('done')
    copy.t.progress({ bytesDone, filesDone, current: offer.items[index]?.name })
    copy.idle = setTimeout(() => copy.t.finish('cancelled', 'Copia interrotta in Esplora risorse (annullata o file saltati)'), EXTERNAL_IDLE_MS)
  }

  /** Lists the copied remote files and puts them on the clipboard as virtual files. */
  private async offerVirtual(clip: InternalClip): Promise<boolean> {
    const v = this.deps.native.virtual
    if (!v || !this.deps.openRemote) return false
    try {
      const items = await buildVirtualItems(this.deps.endpoint(clip.ref).fs, clip.paths)
      if (!items || this.clip !== clip || !this.stillOurs(clip)) return false
      const id = this.addOffer({ ref: clip.ref, items, paths: clip.paths })
      const ok = v.offer(id, clip.marker, clip.paths.join('\n'), items.map(({ name, size, mtime, dir }) => ({ name, size, mtime, dir })))
      if (!ok) return false
      // applied on the clipboard thread: wait for it, then remember the new sequence number
      for (let i = 0; i < 50; i++) {
        const st = v.status()
        if (st && st.offer === id) {
          if (st.hr < 0) {
            console.warn(`virtual files: OleSetClipboard failed (0x${(st.hr >>> 0).toString(16)}), falling back to staging`)
            return false
          }
          clip.seq = this.deps.native.sequence()
          return true
        }
        await new Promise((r) => setTimeout(r, 20))
      }
      return false
    } catch (e) {
      console.warn('virtual files:', (e as Error).message)
      return false
    }
  }

  /** Test hook: reads the current virtual offer back through COM, like Explorer would. */
  virtualSelfTest(): Promise<string> {
    const v = this.deps.native.virtual
    if (!v) return Promise.reject(new Error('virtual files not available'))
    return new Promise((resolve, reject) => {
      this.selfTestWaiters.push(resolve)
      if (!v.selfTest()) reject(new Error('selfTest failed'))
    })
  }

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
    const clip: InternalClip = { ref, paths: [...paths], move, marker, staged: false, autoChecked: false, seq: native.sequence() }
    this.clip = clip
    if (ref.kind === 'remote' && !move) clip.virtual = this.offerVirtual(clip)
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
    if (clip.virtual && (await clip.virtual)) return // already on the clipboard as virtual files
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
