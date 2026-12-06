// Streaming extraction of a tar archive (from `tar -czf -` on the server, already gunzipped) into a local
// folder. Only regular files and folders are created: links, devices and anything else are skipped, and no
// entry can land outside the destination ("..", absolute paths). Names Windows can't hold are reported.
import { once } from 'node:events'
import { createWriteStream, promises as fs } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { finished } from 'node:stream/promises'

export interface ExtractHooks {
  signal?: AbortSignal
  /** A file is about to be written (relative path with '/'). */
  onFile?: (rel: string) => void
  onBytes?: (n: number) => void
  /** Write to "<name>.wbpart" and rename when complete (default true). */
  tempName?: boolean
  /** Leading path components to drop (1 = the archived folder itself becomes `dest`). */
  strip?: number
}

export interface ExtractResult {
  files: number
  bytes: number
  skipped: number
  errors: { path: string; message: string }[]
}

export class ExtractAbortedError extends Error {
  constructor() {
    super('Operazione annullata')
    this.name = 'ExtractAbortedError'
  }
}

/** Pull-style reader over an async stream of chunks. */
class Reader {
  private cur: Buffer = Buffer.alloc(0)
  private readonly it: AsyncIterator<Buffer>
  constructor(src: AsyncIterable<Buffer>) {
    this.it = src[Symbol.asyncIterator]()
  }
  private async fill(): Promise<boolean> {
    const r = await this.it.next()
    if (r.done) return false
    const v = Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value)
    this.cur = this.cur.length ? Buffer.concat([this.cur, v]) : v
    return true
  }
  /** Exactly n bytes, or null at the end of the stream. */
  async exact(n: number): Promise<Buffer | null> {
    while (this.cur.length < n) if (!(await this.fill())) return null
    const b = this.cur.subarray(0, n)
    this.cur = this.cur.subarray(n)
    return b
  }
  async *chunks(n: number): AsyncGenerator<Buffer> {
    while (n > 0) {
      if (!this.cur.length && !(await this.fill())) throw new Error('archivio troncato')
      const take = Math.min(n, this.cur.length)
      const b = this.cur.subarray(0, take)
      this.cur = this.cur.subarray(take)
      n -= take
      yield b
    }
  }
  async skip(n: number): Promise<void> {
    for await (const _ of this.chunks(n)); // eslint-disable-line @typescript-eslint/no-unused-vars
  }
}

const str = (b: Buffer, s: number, e: number): string => {
  const z = b.indexOf(0, s)
  return b.toString('utf8', s, z >= 0 && z < e ? z : e)
}
const num = (b: Buffer, s: number, e: number): number => {
  if (b[s] & 0x80) {
    // GNU base-256 (sizes over 8 GB)
    let v = b[s] & 0x7f
    for (let i = s + 1; i < e; i++) v = v * 256 + b[i]
    return v
  }
  const t = str(b, s, e).trim()
  return t ? parseInt(t, 8) : 0
}
const checksumOk = (h: Buffer): boolean => {
  let sum = 0
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]
  return sum === num(h, 148, 156)
}
const pad = (size: number): number => (512 - (size % 512)) % 512

/** "len key=value\n" records of a pax extended header. */
function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let i = 0
  while (i < data.length) {
    const space = data.indexOf(0x20, i)
    if (space < 0) break
    const len = parseInt(data.toString('utf8', i, space), 10)
    if (!len) break
    const rec = data.toString('utf8', space + 1, i + len - 1)
    const eq = rec.indexOf('=')
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1)
    i += len
  }
  return out
}

const BAD_WIN = /[<>:"\\|?*\x00-\x1f]/

export async function extractTar(src: AsyncIterable<Buffer>, dest: string, hooks: ExtractHooks = {}): Promise<ExtractResult> {
  const r = new Reader(src)
  const res: ExtractResult = { files: 0, bytes: 0, skipped: 0, errors: [] }
  const root = resolve(dest)
  const strip = hooks.strip ?? 0
  const tempName = hooks.tempName !== false
  await fs.mkdir(root, { recursive: true })
  let longName: string | null = null
  let pax: Record<string, string> = {}
  const check = (): void => {
    if (hooks.signal?.aborted) throw new ExtractAbortedError()
  }

  for (;;) {
    check()
    const h = await r.exact(512)
    if (!h) break // no end-of-archive blocks: tolerated
    if (h.every((x) => x === 0)) break // end of archive
    if (!checksumOk(h)) throw new Error('archivio non valido (intestazione tar danneggiata)')
    const type = String.fromCharCode(h[156] || 48)
    let size = num(h, 124, 136)
    if (pax.size) size = Number(pax.size)
    const prefix = h.toString('latin1', 257, 262) === 'ustar' ? str(h, 345, 500) : ''
    let name = longName ?? pax.path ?? (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100))
    const mtime = pax.mtime ? Number(pax.mtime) : num(h, 136, 148)
    longName = null
    if (type === 'L' || type === 'x' || type === 'g') {
      // metadata for the next entry (GNU long name, pax header); 'g' (global) is ignored
      const data = Buffer.concat(await collect(r, size))
      await r.skip(pad(size))
      if (type === 'L') longName = data.toString('utf8').replace(/\0+$/, '')
      else if (type === 'x') pax = parsePax(data)
      continue
    }
    pax = {}
    const parts = name.split('/').filter((p) => p && p !== '.')
    const rel = parts.slice(strip)
    const relText = rel.join('/')
    const unsafe = parts.includes('..') || name.startsWith('/')
    const badName = rel.find((p) => BAD_WIN.test(p) || /[. ]$/.test(p))
    const target = rel.length ? join(root, ...rel) : root
    const outside = !(target === root || target.startsWith(root + sep))

    if (type === '5') {
      await r.skip(size + pad(size))
      if (!rel.length) continue
      if (unsafe || outside) {
        res.errors.push({ path: name, message: 'percorso non sicuro nell\'archivio' })
        continue
      }
      if (badName) {
        res.errors.push({ path: relText, message: `nome non valido su Windows: "${badName}"` })
        continue
      }
      await fs.mkdir(target, { recursive: true })
      continue
    }
    if (type !== '0' && type !== '7') {
      // links, devices, fifos: not recreated (same as a normal download, which skips them)
      await r.skip(size + pad(size))
      res.skipped++
      continue
    }
    if (unsafe || outside || !rel.length || badName) {
      await r.skip(size + pad(size))
      res.errors.push({
        path: relText || name,
        message: unsafe || outside || !rel.length ? 'percorso non sicuro nell\'archivio' : `nome non valido su Windows: "${badName}"`
      })
      continue
    }
    hooks.onFile?.(relText)
    const out = tempName ? target + '.wbpart' : target
    let ws: ReturnType<typeof createWriteStream> | null = null
    let writeError: Error | null = null
    try {
      await fs.mkdir(join(target, '..'), { recursive: true })
      ws = createWriteStream(out)
      await once(ws, 'open')
    } catch (e) {
      writeError = e as Error
      ws?.destroy()
      ws = null
    }
    try {
      for await (const c of r.chunks(size)) {
        check()
        if (ws && !writeError) {
          if (!ws.write(c)) await Promise.race([once(ws, 'drain'), once(ws, 'error').then(([e]) => (writeError = e as Error))])
        }
        res.bytes += c.length
        hooks.onBytes?.(c.length)
      }
    } catch (e) {
      // cancelled or connection lost in the middle of a file: no half-written file is left behind
      ws?.destroy()
      await fs.rm(out, { force: true }).catch(() => undefined)
      throw e
    }
    await r.skip(pad(size))
    if (ws) {
      ws.end()
      try {
        await finished(ws)
      } catch (e) {
        writeError ??= e as Error
      }
    }
    if (writeError) {
      await fs.rm(out, { force: true }).catch(() => undefined)
      res.errors.push({ path: relText, message: writeError.message })
      continue
    }
    if (tempName) await fs.rename(out, target)
    if (mtime > 0) await fs.utimes(target, mtime, mtime).catch(() => undefined)
    res.files++
  }
  return res
}

async function collect(r: Reader, n: number): Promise<Buffer[]> {
  const out: Buffer[] = []
  for await (const c of r.chunks(n)) out.push(Buffer.from(c))
  return out
}
