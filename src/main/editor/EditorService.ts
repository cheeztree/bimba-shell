import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { once } from 'node:events'
import type { EditedFile, SessionId } from '@shared/ipc'
import type { FileSystem } from '../fs/FileSystem'

export interface EditorDeps {
  /** SFTP of a session (throws if the session is closed). */
  remoteFs(sessionId: SessionId): FileSystem
  hostLabel(sessionId: SessionId): string
  /** Start the external editor on a local file. */
  launch(localPath: string): Promise<void>
  /** The remote file changed since it was opened: true = overwrite it with the local copy. */
  confirmOverwrite(file: EditedFile, remote: { size: number; mtime: number }, known: { size: number; mtime: number }): Promise<boolean>
  emit(file: EditedFile): void
  emitRemoved(id: string): void
  /** Folder for the local copies (one subfolder per edited file). */
  cacheDir: string
  /** Wait after the last change event before uploading (editors write in several steps). */
  settleMs?: number
  /** Polling interval, for editors whose saves fs.watch misses. */
  pollMs?: number
}

interface Entry {
  file: EditedFile
  watcher?: FSWatcher
  poll?: ReturnType<typeof setInterval>
  settle?: ReturnType<typeof setTimeout>
  /** sha256 of the content last downloaded or uploaded: a save with the same bytes is not uploaded. */
  hash: string
  /** Local size+mtime last seen, to skip hashing on every poll. */
  seen: string
  /** Remote mtime/size after our last download/upload, to notice changes made by others. */
  remote: { size: number; mtime: number }
  /** Uploads run one at a time; a save during an upload triggers one more pass. */
  busy: boolean
  again: boolean
}

/**
 * "Modifica" on a remote file, like WinSCP's external editor: download to a private folder, open the
 * editor, upload the file back every time it is saved. The upload rewrites the remote file in place
 * (same inode, owner and permissions), and asks first if someone else changed it on the server meanwhile.
 */
export class EditorService {
  private readonly entries = new Map<string, Entry>()
  private readonly settleMs: number
  private readonly pollMs: number

  constructor(private readonly deps: EditorDeps) {
    this.settleMs = deps.settleMs ?? 400
    this.pollMs = deps.pollMs ?? 1500
  }

  list(): EditedFile[] {
    return [...this.entries.values()].map((e) => ({ ...e.file }))
  }

  async open(sessionId: SessionId, remotePath: string): Promise<EditedFile> {
    const existing = [...this.entries.values()].find(
      (e) => e.file.sessionId === sessionId && e.file.remotePath === remotePath && e.file.state !== 'closed'
    )
    // Same file again with changes not uploaded yet: back to that copy, nothing is fetched over it.
    if (existing && !(await this.untouched(existing))) {
      await this.deps.launch(existing.file.localPath)
      return { ...existing.file }
    }
    // Otherwise always the server's file as it is right now (a log keeps growing, and the size and date
    // the server reports can lag behind its content, so they can't tell whether it changed).
    const fresh = await this.download(sessionId, remotePath)
    try {
      if (existing && this.entries.has(existing.file.id) && existing.hash === fresh.hash) {
        // nothing new: the copy the editor already shows
        existing.remote = fresh.remote
        await this.drop(fresh)
        await this.deps.launch(existing.file.localPath)
        return { ...existing.file }
      }
      // Changed: the new copy lives in a new folder. Rewriting the old one is not enough: an editor that
      // already shows it (Notepad++) just switches back to the old text, and Notepad never reloads.
      if (existing) this.retire(existing)
      await this.deps.launch(fresh.file.localPath)
    } catch (err) {
      await this.drop(fresh)
      throw err
    }
    return { ...fresh.file }
  }

  /** Download the server's file to a new local copy, followed from now on (the editor is not started). */
  private async download(sessionId: SessionId, remotePath: string): Promise<Entry> {
    const fs = this.deps.remoteFs(sessionId)
    const info = await fs.stat(remotePath)
    if (info.type === 'dir' || info.targetType === 'dir') throw new Error(`"${info.name}" è una cartella`)
    const id = randomUUID()
    const name = basename(remotePath.replace(/\/+$/, '')) || 'file'
    const dir = join(this.deps.cacheDir, id)
    await mkdir(dir, { recursive: true })
    const localPath = join(dir, safeLocalName(name))
    const file: EditedFile = {
      id,
      sessionId,
      host: this.deps.hostLabel(sessionId),
      remotePath,
      name,
      localPath,
      state: 'opening',
      uploads: 0,
      pending: false
    }
    const entry: Entry = {
      file,
      hash: '',
      seen: '',
      remote: { size: info.size, mtime: info.mtime },
      busy: false,
      again: false
    }
    this.entries.set(id, entry)
    this.update(entry)
    try {
      await pipeline(await fs.readStream(remotePath), createWriteStream(localPath))
      const data = await readFile(localPath)
      entry.hash = sha256(data)
      entry.seen = await this.localStamp(localPath)
      entry.file.state = 'watching'
      this.watch(entry)
      this.update(entry)
    } catch (err) {
      await this.drop(entry)
      throw err
    }
    return entry
  }

  /** Forget a copy and delete it. */
  private async drop(entry: Entry): Promise<void> {
    this.retire(entry)
    await rm(join(this.deps.cacheDir, entry.file.id), { recursive: true, force: true }).catch(() => undefined)
  }

  async action(id: string, action: 'upload' | 'reopen' | 'stop' | 'reveal', reveal?: (path: string) => void): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return
    if (action === 'reopen') await this.deps.launch(entry.file.localPath)
    else if (action === 'reveal') reveal?.(entry.file.localPath)
    else if (action === 'upload') await this.upload(entry, true)
    else {
      this.dispose(entry)
      this.entries.delete(id)
      this.deps.emitRemoved(id)
      await rm(join(this.deps.cacheDir, id), { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** The session ended: stop following its files but keep the local copies (they may hold unsaved work). */
  sessionClosed(sessionId: SessionId): void {
    for (const e of this.entries.values()) {
      if (e.file.sessionId !== sessionId || e.file.state === 'closed') continue
      this.dispose(e)
      e.file.state = 'closed'
      e.file.error = e.file.pending ? 'Sessione chiusa: le ultime modifiche non sono state caricate' : undefined
      this.update(e)
    }
  }

  /** Stop all watchers (app exit). Local copies stay; cleanCache removes old ones at a later start. */
  dispose(entry?: Entry): void {
    if (!entry) {
      this.entries.forEach((e) => this.dispose(e))
      return
    }
    entry.watcher?.close()
    entry.watcher = undefined
    clearInterval(entry.poll)
    clearTimeout(entry.settle)
  }

  /** Remove local copies left by earlier runs, older than `maxAgeMs` (default 7 days). */
  async cleanCache(maxAgeMs = 7 * 24 * 3600_000): Promise<void> {
    const names = await readdir(this.deps.cacheDir).catch(() => [] as string[])
    for (const n of names) {
      if (this.entries.has(n)) continue
      const p = join(this.deps.cacheDir, n)
      const s = await stat(p).catch(() => null)
      if (s && Date.now() - s.mtimeMs > maxAgeMs) await rm(p, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private watch(entry: Entry): void {
    const { localPath } = entry.file
    const dir = join(this.deps.cacheDir, entry.file.id)
    const schedule = (): void => {
      clearTimeout(entry.settle)
      entry.settle = setTimeout(() => void this.check(entry), this.settleMs)
    }
    // Watch the folder, not the file: many editors save by writing a new file and renaming it over the old one.
    try {
      entry.watcher = watch(dir, () => schedule())
      entry.watcher.on('error', () => undefined)
    } catch {
      /* polling below still works */
    }
    entry.poll = setInterval(() => {
      void this.localStamp(localPath).then((s) => s !== entry.seen && schedule())
    }, this.pollMs)
  }

  /** The local copy has no changes of its own (or is gone): a fresh download loses nothing. */
  private async untouched(entry: Entry): Promise<boolean> {
    const file = entry.file
    if (file.state !== 'watching' || file.pending || entry.busy) return false
    const local = await readFile(file.localPath).catch(() => null)
    return !local || sha256(local) === entry.hash // saved but not checked yet: the upload comes first
  }

  /** Stop following a copy that a fresh one replaces. It stays on disk for the editor that shows it. */
  private retire(entry: Entry): void {
    this.dispose(entry)
    this.entries.delete(entry.file.id)
    this.deps.emitRemoved(entry.file.id)
  }

  private async check(entry: Entry): Promise<void> {
    if (entry.file.state === 'closed' || !this.entries.has(entry.file.id)) return
    const stamp = await this.localStamp(entry.file.localPath)
    if (!stamp) return // mid-save (file renamed away): the next event will bring it back
    entry.seen = stamp
    const data = await readFile(entry.file.localPath).catch(() => null)
    if (!data || sha256(data) === entry.hash) return
    entry.file.pending = true
    await this.upload(entry, false)
  }

  private async upload(entry: Entry, manual: boolean): Promise<void> {
    if (entry.file.state === 'closed') return
    if (entry.busy) {
      entry.again = true
      return
    }
    entry.busy = true
    try {
      do {
        entry.again = false
        await this.uploadOnce(entry, manual)
      } while (entry.again)
    } finally {
      entry.busy = false
    }
  }

  private async uploadOnce(entry: Entry, manual: boolean): Promise<void> {
    const file = entry.file
    try {
      const data = await readFile(file.localPath)
      const hash = sha256(data)
      if (hash === entry.hash && !manual) {
        file.pending = false
        return this.update(entry)
      }
      file.state = 'uploading'
      file.error = undefined
      this.update(entry)
      const fs = this.deps.remoteFs(file.sessionId)
      const now = await fs.stat(file.remotePath).catch(() => null)
      // Changed on the server by someone else since we last read or wrote it?
      if (now && (now.mtime !== entry.remote.mtime || now.size !== entry.remote.size)) {
        const ok = await this.deps.confirmOverwrite({ ...file }, { size: now.size, mtime: now.mtime }, { ...entry.remote })
        if (!ok) {
          file.state = 'error'
          file.pending = true
          file.error = 'Non caricato: il file sul server è cambiato'
          // don't ask again for this server version; the next save goes through
          entry.remote = { size: now.size, mtime: now.mtime }
          return this.update(entry)
        }
      }
      // Rewrite in place: keeps owner, group and permissions of the remote file.
      const write = await fs.writeStream(file.remotePath, 'w')
      const closed = once(write, 'close').catch(() => undefined)
      await pipeline(createReadStream(file.localPath), write)
      await closed // the remote handle is closed: the server has the whole file
      const after = await fs.stat(file.remotePath)
      entry.remote = { size: after.size, mtime: after.mtime }
      entry.hash = hash
      file.uploads++
      file.lastUpload = Date.now()
      file.pending = false
      file.state = 'watching'
      this.update(entry)
    } catch (err) {
      if (file.state === 'closed') return
      file.state = 'error'
      file.pending = true
      file.error = (err as Error).message
      this.update(entry)
    }
  }

  private async localStamp(p: string): Promise<string> {
    const s = await stat(p).catch(() => null)
    return s ? `${s.size}:${s.mtimeMs}` : ''
  }

  private update(entry: Entry): void {
    this.deps.emit({ ...entry.file })
  }
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Remote names can hold characters Windows refuses in file names. */
export function safeLocalName(name: string): string {
  let n = name.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '')
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n
  return n || 'file'
}
