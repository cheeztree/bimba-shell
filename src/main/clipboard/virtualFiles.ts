import type { SFTPWrapper } from 'ssh2'
// Remote -> Explorer without waiting: the copied remote files are offered as virtual files
// (see src/native/wbclip.cc). Explorer asks for bytes as it copies; they are read over SFTP with
// read-ahead, so a sequential copy is not slowed down by one round trip per chunk.
import type { FileEntry } from '@shared/ipc'

export interface VirtualItem {
  /** Relative Windows path shown to Explorer ("folder\file.txt"). */
  name: string
  size: number
  mtime: number
  dir: boolean
  /** Remote path (files only). */
  path: string
}

export interface TreeSource {
  stat(path: string): Promise<FileEntry>
  list(path: string): Promise<{ entries: FileEntry[] }>
}

export const VIRTUAL_MAX_ENTRIES = 20000
const MAX_NAME = 259 // MAX_PATH - 1

/** Characters Windows does not accept in a file name. */
export const winName = (n: string): string => n.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, (m) => '_'.repeat(m.length)) || '_'

/**
 * Lists the copied paths recursively (folders before their content). Null when it cannot be offered as
 * virtual files: too many entries or a path too long for Explorer's descriptor.
 */
export async function buildVirtualItems(src: TreeSource, paths: string[], max = VIRTUAL_MAX_ENTRIES): Promise<VirtualItem[] | null> {
  const out: VirtualItem[] = []
  const add = (it: VirtualItem): boolean => {
    if (it.name.length > MAX_NAME || out.length >= max) return false
    out.push(it)
    return true
  }
  const visitDir = async (dirPath: string, rel: string): Promise<boolean> => {
    const l = await src.list(dirPath)
    for (const e of [...l.entries].sort((a, b) => a.name.localeCompare(b.name))) {
      const name = rel + '\\' + winName(e.name)
      const isDir = e.type === 'dir'
      if (e.type === 'link' && e.targetType !== 'file') continue // links to folders (loops) and broken links
      if (!add({ name, size: isDir ? 0 : e.size, mtime: e.mtime, dir: isDir, path: e.path })) return false
      if (isDir && !(await visitDir(e.path, name))) return false
    }
    return true
  }
  for (const p of paths) {
    const e = await src.stat(p)
    const isDir = e.type === 'dir' || (e.type === 'link' && e.targetType === 'dir')
    const name = winName(e.name)
    if (!add({ name, size: isDir ? 0 : e.size, mtime: e.mtime, dir: isDir, path: e.path })) return null
    if (isDir && !(await visitDir(e.path, name))) return null
  }
  return out
}

export interface RemoteFile {
  /** Up to `length` bytes at `offset` (fewer only at the end of the file). */
  read(offset: number, length: number): Promise<Buffer>
  close(): void
}

/** Sequential read-ahead over a remote file: keeps up to `ahead` chunks in flight past the last read. */
export class PrefetchReader {
  private chunks = new Map<number, Promise<Buffer>>()

  constructor(
    private readonly file: RemoteFile,
    private readonly size: number,
    private readonly chunk = 256 * 1024,
    private readonly ahead = 8
  ) {}

  private get(start: number): Promise<Buffer> {
    let p = this.chunks.get(start)
    if (!p) {
      p = this.file.read(start, Math.min(this.chunk, this.size - start))
      p.catch(() => undefined) // a failed prefetch only matters if that chunk is asked for
      this.chunks.set(start, p)
    }
    return p
  }

  async read(offset: number, length: number): Promise<Buffer> {
    const end = Math.min(this.size, offset + length)
    if (offset >= end) return Buffer.alloc(0)
    const first = Math.floor(offset / this.chunk) * this.chunk
    for (const k of this.chunks.keys()) if (k < first) this.chunks.delete(k) // behind us: done
    const needed: Promise<Buffer>[] = []
    for (let s = first; s < end; s += this.chunk) needed.push(this.get(s))
    for (let s = first, n = 0; n < this.ahead + needed.length && s < this.size; s += this.chunk, n++) this.get(s)
    const parts = await Promise.all(needed)
    const buf = Buffer.concat(parts)
    return buf.subarray(offset - first, end - first)
  }

  close(): void {
    this.chunks.clear()
    this.file.close()
  }
}

type SftpLike = Pick<SFTPWrapper, 'open' | 'read' | 'close'>

/** A remote file opened for reading; servers return at most 32-256 KB per read, so reads are looped. */
export async function openSftpFile(sftp: SftpLike, path: string, onClose: () => void): Promise<RemoteFile> {
  const handle = await new Promise<Buffer>((res, rej) => void sftp.open(path, 'r', (e, h) => (e ? rej(e) : res(h))))
  const readOnce = (buf: Buffer, off: number, len: number, pos: number): Promise<number> =>
    new Promise((res, rej) => void sftp.read(handle, buf, off, len, pos, (e, n) => (e ? rej(e) : res(n))))
  let closed = false
  return {
    async read(offset, length) {
      const buf = Buffer.alloc(length)
      let got = 0
      while (got < length) {
        const n = await readOnce(buf, got, length - got, offset + got).catch((e: Error & { code?: number }) => {
          if (e.code === 1) return 0 // SSH_FX_EOF
          throw e
        })
        if (n <= 0) break
        got += n
      }
      return buf.subarray(0, got)
    },
    close() {
      if (closed) return
      closed = true
      sftp.close(handle, () => onClose())
    }
  }
}
