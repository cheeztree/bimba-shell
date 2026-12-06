import { createReadStream, createWriteStream, promises as fs, type Stats } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import { homedir } from 'node:os'
import type { DirListing, FileEntry, FileType } from '@shared/ipc'
import { mapLimit, UnsafeDeleteError, type FileSystem } from './FileSystem'
import { localPath as lp } from './paths'

/** Special path that lists the drives ("Questo PC"). */
export const DRIVES = ''

function typeOf(st: Stats): FileType {
  if (st.isSymbolicLink()) return 'link'
  if (st.isDirectory()) return 'dir'
  if (st.isFile()) return 'file'
  return 'other'
}

/** Throws before anything is touched if any path is a drive/share root or empty. */
export function assertLocalDeletable(paths: string[]): void {
  for (const path of paths) if (lp.isRoot(path)) throw new UnsafeDeleteError(path)
}

export class LocalFs implements FileSystem {
  readonly separator = '\\' as const

  async home(): Promise<string> {
    return homedir()
  }

  private async drives(): Promise<DirListing> {
    const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('')
    const found = await mapLimit(letters, 8, async (l) => {
      const root = `${l}:\\`
      return fs.stat(root).then(
        (st): FileEntry => ({ name: `${l}:`, path: root, type: 'dir', size: 0, mtime: st.mtimeMs, hidden: false }),
        () => null
      )
    })
    return { path: DRIVES, entries: found.filter((e): e is FileEntry => e !== null), fetchedAt: Date.now() }
  }

  private async entry(dir: string, name: string): Promise<FileEntry | null> {
    const path = lp.join(dir, name)
    let st: Stats
    try {
      st = await fs.lstat(path)
    } catch {
      return null // vanished or no access (e.g. pagefile.sys)
    }
    const e: FileEntry = {
      name,
      path,
      type: typeOf(st),
      size: st.isDirectory() ? 0 : st.size,
      mtime: st.mtimeMs,
      // POSIX permission bits are meaningless on Windows: leave mode undefined
      hidden: name.startsWith('.') || /^(\$|desktop\.ini$|thumbs\.db$|ntuser\.)/i.test(name)
    }
    if (e.type === 'link') {
      const [target, real] = await Promise.all([fs.readlink(path).catch(() => undefined), fs.stat(path).catch(() => null)])
      e.linkTarget = target
      e.targetType = real ? (real.isDirectory() ? 'dir' : 'file') : 'broken'
      if (real && !real.isDirectory()) e.size = real.size
    }
    return e
  }

  async list(path: string): Promise<DirListing> {
    if (path.trim() === DRIVES) return this.drives()
    const dir = lp.normalize(path)
    const names = await fs.readdir(dir)
    const entries = (await mapLimit(names, 32, (n) => this.entry(dir, n))).filter((e): e is FileEntry => e !== null)
    return { path: dir, entries, fetchedAt: Date.now() }
  }

  async stat(path: string): Promise<FileEntry> {
    const e = await this.entry(lp.dirname(path), lp.basename(path))
    if (!e) throw Object.assign(new Error(`Not found: ${path}`), { code: 'ENOENT' })
    return e
  }

  async mkdir(path: string): Promise<void> {
    await fs.mkdir(path)
  }

  async rename(from: string, to: string): Promise<void> {
    // fs.rename silently replaces files on Windows; a rename must never overwrite.
    if (from.toLowerCase() !== to.toLowerCase() && (await fs.lstat(to).then(() => true, () => false))) {
      throw Object.assign(new Error(`"${lp.basename(to)}" already exists`), { code: 'EEXIST' })
    }
    await fs.rename(from, to)
  }

  async delete(paths: string[]): Promise<void> {
    assertLocalDeletable(paths)
    // rm with recursive does not follow junctions/symlinks: it removes the link itself.
    await mapLimit(paths, 4, (path) => fs.rm(path, { recursive: true, force: false, maxRetries: 2 }))
  }

  async chmod(paths: string[], mode: number): Promise<void> {
    await mapLimit(paths, 8, (path) => fs.chmod(path, mode))
  }

  async complete(partial: string): Promise<string[]> {
    const endsSep = /[\\/]$/.test(partial)
    const dir = endsSep ? partial : lp.dirname(partial)
    const prefix = endsSep ? '' : lp.basename(partial).toLowerCase()
    const listing = await this.list(dir).catch(() => null)
    if (!listing) return []
    return listing.entries
      .filter((e) => (e.type === 'dir' || e.targetType === 'dir') && e.name.toLowerCase().startsWith(prefix))
      .map((e) => e.path)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 50)
  }

  async readStream(path: string, start = 0): Promise<Readable> {
    return createReadStream(path, { start, highWaterMark: 256 * 1024 })
  }

  async writeStream(path: string, flags: 'w' | 'wx' | 'r+', start?: number): Promise<Writable> {
    return createWriteStream(path, { flags, start })
  }

  async setMtime(path: string, mtime: number): Promise<void> {
    const st = await fs.stat(path)
    await fs.utimes(path, st.atime, new Date(mtime))
  }
}
