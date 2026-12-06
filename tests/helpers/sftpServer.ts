// Minimal SFTP v3 subsystem backed by a local folder, for tests and manual runs.
// Remote "/" maps to `root`. Symlinks, permissions and huge folders are virtual
// (Windows can't create POSIX symlinks/modes without admin rights).
import { promises as fs, type Stats } from 'node:fs'
import { join, posix } from 'node:path'
import ssh2, { type Attributes, type SFTPWrapper } from 'ssh2'

const { STATUS_CODE, OPEN_MODE } = ssh2.utils.sftp

export interface SftpBackendOptions {
  root: string
  /** Virtual symlinks: remote path -> target (absolute or relative). */
  links?: Record<string, string>
  /** Virtual folders with N generated files (for performance tests). */
  bigDirs?: Record<string, number>
  /** Artificial latency per request, ms. */
  latencyMs?: number
}

const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000

export function attachSftp(sftp: SFTPWrapper, opts: SftpBackendOptions): void {
  const modes = new Map<string, number>() // virtual permission bits
  const handles = new Map<number, { kind: 'file'; fh: fs.FileHandle } | { kind: 'dir'; path: string; items?: { filename: string; longname: string; attrs: Attributes }[]; pos: number }>()
  let nextHandle = 1
  const links = opts.links ?? {}
  const bigDirs = opts.bigDirs ?? {}

  const norm = (p: string): string => posix.normalize(posix.isAbsolute(p) ? p : posix.join('/home/tester', p)).replace(/\/+$/, '') || '/'
  const local = (p: string): string => join(opts.root, ...norm(p).split('/').filter(Boolean))
  const wait = (): Promise<void> => (opts.latencyMs ? new Promise((r) => setTimeout(r, opts.latencyMs)) : Promise.resolve())

  const toAttrs = (p: string, st: Stats): Attributes => {
    const type = st.isDirectory() ? S_IFDIR : S_IFREG
    const perm = modes.get(p) ?? (st.isDirectory() ? 0o755 : 0o644)
    return {
      mode: type | perm,
      uid: 1000,
      gid: 1000,
      size: st.isDirectory() ? 4096 : st.size,
      atime: Math.floor(st.atimeMs / 1000),
      mtime: Math.floor(st.mtimeMs / 1000)
    }
  }
  const linkAttrs = (): Attributes => ({ mode: S_IFLNK | 0o777, uid: 1000, gid: 1000, size: 0, atime: 0, mtime: 1_700_000_000 })
  const longname = (name: string, a: Attributes): string => {
    const t = (a.mode & 0o170000) === S_IFDIR ? 'd' : (a.mode & 0o170000) === S_IFLNK ? 'l' : '-'
    const rwx = [6, 3, 0].map((s) => ['r', 'w', 'x'].map((c, i) => ((a.mode >> s) & (4 >> i) ? c : '-')).join('')).join('')
    return `${t}${rwx}    1 tester   tester   ${String(a.size).padStart(8)} Dec  6 12:00 ${name}`
  }

  const resolveLinks = (p: string, depth = 0): string => {
    if (depth > 8) throw Object.assign(new Error('loop'), { code: 'ELOOP' })
    const parts = norm(p).split('/').filter(Boolean)
    let cur = '/'
    for (const part of parts) {
      cur = posix.join(cur, part)
      if (links[cur] !== undefined) cur = resolveLinks(posix.resolve(posix.dirname(cur), links[cur]), depth + 1)
    }
    return cur
  }

  async function statPath(p: string, follow: boolean): Promise<Attributes> {
    const n = norm(p)
    if (!follow && links[n] !== undefined) return linkAttrs()
    const real = resolveLinks(n)
    const big = Object.keys(bigDirs).find((d) => posix.dirname(real) === d)
    if (big) {
      const i = Number(/(\d+)/.exec(posix.basename(real))?.[1] ?? -1)
      if (i >= 0 && i < bigDirs[big]) return { mode: S_IFREG | 0o644, uid: 1000, gid: 1000, size: i, atime: 0, mtime: 1_700_000_000 + i }
    }
    if (bigDirs[real] !== undefined) return { mode: S_IFDIR | 0o755, uid: 1000, gid: 1000, size: 4096, atime: 0, mtime: 1_700_000_000 }
    return toAttrs(real, await fs.stat(local(real)))
  }

  const fail = (reqid: number, err: unknown): void => {
    const code = (err as NodeJS.ErrnoException).code
    const status =
      code === 'ENOENT'
        ? STATUS_CODE.NO_SUCH_FILE
        : code === 'EACCES' || code === 'EPERM'
          ? STATUS_CODE.PERMISSION_DENIED
          : STATUS_CODE.FAILURE
    sftp.status(reqid, status, (err as Error).message)
  }
  const run = (reqid: number, fn: () => Promise<void>): void => {
    void wait()
      .then(fn)
      .catch((e) => fail(reqid, e))
  }
  const newHandle = (h: (typeof handles extends Map<number, infer V> ? V : never)): Buffer => {
    const id = nextHandle++
    handles.set(id, h)
    const b = Buffer.alloc(4)
    b.writeUInt32BE(id)
    return b
  }
  const getHandle = (b: Buffer) => handles.get(b.readUInt32BE(0))

  sftp.on('REALPATH', (reqid, p) =>
    run(reqid, async () => {
      const n = norm(p === '.' || p === '' ? '/home/tester' : p)
      sftp.name(reqid, [{ filename: n, longname: n, attrs: {} as Attributes }])
    })
  )
  sftp.on('STAT', (reqid, p) => run(reqid, async () => void sftp.attrs(reqid, await statPath(p, true))))
  sftp.on('LSTAT', (reqid, p) => run(reqid, async () => void sftp.attrs(reqid, await statPath(p, false))))
  sftp.on('READLINK', (reqid, p) =>
    run(reqid, async () => {
      const t = links[norm(p)]
      if (t === undefined) return void sftp.status(reqid, STATUS_CODE.FAILURE, 'not a link')
      sftp.name(reqid, [{ filename: t, longname: t, attrs: {} as Attributes }])
    })
  )
  sftp.on('OPENDIR', (reqid, p) =>
    run(reqid, async () => {
      const real = resolveLinks(p)
      const a = await statPath(real, true)
      if ((a.mode & 0o170000) !== S_IFDIR) return void sftp.status(reqid, STATUS_CODE.FAILURE, 'not a directory')
      sftp.handle(reqid, newHandle({ kind: 'dir', path: real, pos: 0 }))
    })
  )
  sftp.on('READDIR', (reqid, hb) =>
    run(reqid, async () => {
      const h = getHandle(hb)
      if (!h || h.kind !== 'dir') return void sftp.status(reqid, STATUS_CODE.FAILURE)
      if (h.items) {
        // Real servers answer READDIR in batches; one huge NAME packet would exceed the packet limit.
        if (h.pos >= h.items.length) return void sftp.status(reqid, STATUS_CODE.EOF)
        const batch = h.items.slice(h.pos, h.pos + 200)
        h.pos += batch.length
        return void sftp.name(reqid, batch)
      }
      const out: { filename: string; longname: string; attrs: Attributes }[] = []
      if (bigDirs[h.path] !== undefined) {
        for (let i = 0; i < bigDirs[h.path]; i++) {
          const name = `file-${String(i).padStart(5, '0')}.txt`
          const a: Attributes = { mode: S_IFREG | 0o644, uid: 1000, gid: 1000, size: i, atime: 0, mtime: 1_700_000_000 + i }
          out.push({ filename: name, longname: longname(name, a), attrs: a })
        }
      } else {
        for (const name of ['.', '..', ...(await fs.readdir(local(h.path)))]) {
          const p = posix.join(h.path, name)
          const a = name === '.' || name === '..' ? { mode: S_IFDIR | 0o755, uid: 1000, gid: 1000, size: 4096, atime: 0, mtime: 0 } : await statPath(p, false)
          out.push({ filename: name, longname: longname(name, a), attrs: a })
        }
      }
      for (const bd of Object.keys(bigDirs)) {
        if (posix.dirname(bd) === h.path) {
          const a: Attributes = { mode: S_IFDIR | 0o755, uid: 1000, gid: 1000, size: 4096, atime: 0, mtime: 1_700_000_000 }
          out.push({ filename: posix.basename(bd), longname: longname(posix.basename(bd), a), attrs: a })
        }
      }
      for (const [lp] of Object.entries(links)) {
        if (posix.dirname(lp) === h.path) {
          const name = posix.basename(lp)
          out.push({ filename: name, longname: longname(name, linkAttrs()), attrs: linkAttrs() })
        }
      }
      h.items = out
      h.pos = Math.min(200, out.length)
      if (!out.length) return void sftp.status(reqid, STATUS_CODE.EOF)
      sftp.name(reqid, out.slice(0, 200))
    })
  )
  sftp.on('OPEN', (reqid, p, flags) =>
    run(reqid, async () => {
      const real = resolveLinks(p)
      let mode = 'r'
      if (flags & OPEN_MODE.WRITE) {
        if (flags & OPEN_MODE.APPEND) mode = 'a'
        else if (flags & OPEN_MODE.TRUNC) mode = flags & OPEN_MODE.READ ? 'w+' : 'w'
        else mode = flags & OPEN_MODE.CREAT ? 'a+' : 'r+'
        if (flags & OPEN_MODE.EXCL) mode = 'wx'
      }
      const fh = await fs.open(local(real), mode === 'a+' ? 'r+' : mode).catch(async (e) => {
        if (mode === 'a+' && e.code === 'ENOENT') return fs.open(local(real), 'w+')
        throw e
      })
      sftp.handle(reqid, newHandle({ kind: 'file', fh }))
    })
  )
  sftp.on('READ', (reqid, hb, offset, len) =>
    run(reqid, async () => {
      const h = getHandle(hb)
      if (!h || h.kind !== 'file') return void sftp.status(reqid, STATUS_CODE.FAILURE)
      const buf = Buffer.alloc(len)
      const { bytesRead } = await h.fh.read(buf, 0, len, offset)
      if (bytesRead === 0) return void sftp.status(reqid, STATUS_CODE.EOF)
      sftp.data(reqid, buf.subarray(0, bytesRead))
    })
  )
  sftp.on('WRITE', (reqid, hb, offset, data) =>
    run(reqid, async () => {
      const h = getHandle(hb)
      if (!h || h.kind !== 'file') return void sftp.status(reqid, STATUS_CODE.FAILURE)
      await h.fh.write(data, 0, data.length, offset)
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('FSTAT', (reqid, hb) =>
    run(reqid, async () => {
      const h = getHandle(hb)
      if (!h || h.kind !== 'file') return void sftp.status(reqid, STATUS_CODE.FAILURE)
      const st = await h.fh.stat()
      sftp.attrs(reqid, toAttrs('', st))
    })
  )
  sftp.on('FSETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK))
  sftp.on('CLOSE', (reqid, hb) =>
    run(reqid, async () => {
      const id = hb.readUInt32BE(0)
      const h = handles.get(id)
      handles.delete(id)
      if (h?.kind === 'file') await h.fh.close()
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('SETSTAT', (reqid, p, attrs) =>
    run(reqid, async () => {
      const real = resolveLinks(p)
      await fs.stat(local(real))
      if (attrs.mode !== undefined) modes.set(real, attrs.mode & 0o7777)
      if (attrs.mtime !== undefined) await fs.utimes(local(real), attrs.atime ?? attrs.mtime, attrs.mtime)
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('MKDIR', (reqid, p) =>
    run(reqid, async () => {
      await fs.mkdir(local(resolveLinks(p)))
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('RMDIR', (reqid, p) =>
    run(reqid, async () => {
      await fs.rmdir(local(resolveLinks(p)))
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('REMOVE', (reqid, p) =>
    run(reqid, async () => {
      const n = norm(p)
      if (links[n] !== undefined) delete links[n]
      else await fs.unlink(local(resolveLinks(n)))
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
  sftp.on('RENAME', (reqid, from, to) =>
    run(reqid, async () => {
      const dst = local(resolveLinks(to))
      if (await fs.stat(dst).then(() => true, () => false)) return void sftp.status(reqid, STATUS_CODE.FAILURE, 'exists')
      await fs.rename(local(resolveLinks(from)), dst)
      sftp.status(reqid, STATUS_CODE.OK)
    })
  )
}
