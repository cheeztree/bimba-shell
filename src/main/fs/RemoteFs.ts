import type { Readable, Writable } from 'node:stream'
import type { Attributes, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import type { DirListing, FileEntry, FileType } from '@shared/ipc'
import { mapLimit, UnsafeDeleteError, type FileSystem } from './FileSystem'
import { remotePath as rp } from './paths'

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000
/** Parallel stat requests when resolving symlinks / recursing. */
const PARALLEL = 16

function typeOf(mode: number | undefined): FileType {
  switch ((mode ?? 0) & S_IFMT) {
    case S_IFDIR:
      return 'dir'
    case S_IFREG:
      return 'file'
    case S_IFLNK:
      return 'link'
    default:
      return 'other'
  }
}

/** "drwxr-xr-x  2 owner group ..." -> owner, group */
function ownerFromLongname(longname: string): { owner?: string; group?: string } {
  const parts = longname.trim().split(/\s+/)
  return parts.length >= 4 ? { owner: parts[2], group: parts[3] } : {}
}

function p<T>(fn: (cb: (err: Error | undefined | null, v: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((err, v) => (err ? reject(err) : resolve(v))))
}

export class RemoteFs implements FileSystem {
  readonly separator = '/' as const
  private homeDir: Promise<string> | null = null

  constructor(private readonly sftp: () => Promise<SFTPWrapper>) {}

  home(): Promise<string> {
    if (!this.homeDir) {
      this.homeDir = this.realpath('.').catch((e) => {
        this.homeDir = null
        throw e
      })
    }
    return this.homeDir
  }

  private async realpath(path: string): Promise<string> {
    const s = await this.sftp()
    return p<string>((cb) => s.realpath(path, cb))
  }

  private async rawStat(path: string, follow: boolean): Promise<Stats> {
    const s = await this.sftp()
    return p<Stats>((cb) => (follow ? s.stat(path, cb) : s.lstat(path, cb)))
  }

  private async readdirRaw(path: string): Promise<FileEntryWithStats[]> {
    const s = await this.sftp()
    return p<FileEntryWithStats[]>((cb) => s.readdir(path, cb))
  }

  private toEntry(dir: string, name: string, attrs: Attributes, longname?: string): FileEntry {
    return {
      name,
      path: rp.join(dir, name),
      type: typeOf(attrs.mode),
      size: attrs.size ?? 0,
      mtime: (attrs.mtime ?? 0) * 1000,
      mode: attrs.mode !== undefined ? attrs.mode & 0o7777 : undefined,
      hidden: name.startsWith('.'),
      ...(longname ? ownerFromLongname(longname) : {})
    }
  }

  async list(path: string): Promise<DirListing> {
    const target = path.trim() === '' ? await this.home() : path
    // canonical path and listing in parallel: one round trip instead of two
    const [canonical, raw] = await Promise.all([this.realpath(target), this.readdirRaw(target)])
    const entries = raw
      .filter((e) => e.filename !== '.' && e.filename !== '..')
      .map((e) => this.toEntry(canonical, e.filename, e.attrs, e.longname))
    await this.resolveLinks(entries)
    return { path: canonical, entries, fetchedAt: Date.now() }
  }

  /** Follow symlinks in parallel so folders-behind-links open like folders. */
  private async resolveLinks(entries: FileEntry[]): Promise<void> {
    const links = entries.filter((e) => e.type === 'link')
    if (!links.length) return
    const s = await this.sftp()
    await mapLimit(links, PARALLEL, async (e) => {
      const [st, target] = await Promise.all([
        this.rawStat(e.path, true).catch(() => null),
        p<string>((cb) => s.readlink(e.path, cb)).catch(() => undefined)
      ])
      e.linkTarget = target
      if (!st) e.targetType = 'broken'
      else {
        e.targetType = typeOf(st.mode) === 'dir' ? 'dir' : 'file'
        if (e.targetType === 'file') e.size = st.size
      }
    })
  }

  async stat(path: string): Promise<FileEntry> {
    const st = await this.rawStat(path, false)
    const e = this.toEntry(rp.dirname(path), rp.basename(path), st)
    await this.resolveLinks([e])
    return e
  }

  async mkdir(path: string): Promise<void> {
    const s = await this.sftp()
    await p<void>((cb) => s.mkdir(path, cb))
  }

  async rename(from: string, to: string): Promise<void> {
    const s = await this.sftp()
    await p<void>((cb) => s.rename(from, to, cb))
  }

  async delete(paths: string[]): Promise<void> {
    for (const path of paths) if (rp.isRoot(path)) throw new UnsafeDeleteError(path)
    await mapLimit(paths, 4, (path) => this.deleteOne(rp.normalize(path)))
  }

  private async deleteOne(path: string): Promise<void> {
    if (rp.isRoot(path)) throw new UnsafeDeleteError(path)
    const s = await this.sftp()
    const st = await this.rawStat(path, false) // lstat: never follow a link into its target
    if (typeOf(st.mode) === 'dir') {
      const children = (await this.readdirRaw(path)).filter((e) => e.filename !== '.' && e.filename !== '..')
      await mapLimit(children, PARALLEL, (c) => this.deleteOne(rp.join(path, c.filename)))
      await p<void>((cb) => s.rmdir(path, cb))
    } else {
      await p<void>((cb) => s.unlink(path, cb))
    }
  }

  async chmod(paths: string[], mode: number, recursive: boolean): Promise<void> {
    const s = await this.sftp()
    const apply = async (path: string): Promise<void> => {
      await p<void>((cb) => s.chmod(path, mode, cb))
      if (!recursive) return
      const st = await this.rawStat(path, false)
      if (typeOf(st.mode) !== 'dir') return
      const children = (await this.readdirRaw(path)).filter((e) => e.filename !== '.' && e.filename !== '..')
      await mapLimit(children, PARALLEL, (c) => (typeOf(c.attrs.mode) === 'link' ? Promise.resolve() : apply(rp.join(path, c.filename))))
    }
    await mapLimit(paths, 4, apply)
  }

  async complete(partial: string): Promise<string[]> {
    const dir = partial.endsWith('/') ? partial : rp.dirname(partial)
    const prefix = partial.endsWith('/') ? '' : rp.basename(partial)
    const listing = await this.list(dir || '/').catch(() => null)
    if (!listing) return []
    return listing.entries
      .filter((e) => (e.type === 'dir' || e.targetType === 'dir') && e.name.startsWith(prefix))
      .map((e) => e.path)
      .sort()
      .slice(0, 50)
  }

  async readStream(path: string, start = 0): Promise<Readable> {
    const s = await this.sftp()
    return s.createReadStream(path, { start, highWaterMark: 256 * 1024 }) as unknown as Readable
  }

  async writeStream(path: string, flags: 'w' | 'wx' | 'r+', start?: number): Promise<Writable> {
    const s = await this.sftp()
    return s.createWriteStream(path, { flags, start, highWaterMark: 256 * 1024 }) as unknown as Writable
  }

  async setMtime(path: string, mtime: number): Promise<void> {
    const s = await this.sftp()
    const t = Math.floor(mtime / 1000)
    await p<void>((cb) => s.utimes(path, t, t, cb))
  }
}
