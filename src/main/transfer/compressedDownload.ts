// Compressed download of one remote folder: `tar -cz` runs on the server and its output is extracted
// here while it arrives. Many small files then cost one stream instead of one SFTP round trip each, and
// text compresses well. Needs a shell and tar on the server; otherwise the caller uses the normal transfer.
import { promises as fs } from 'node:fs'
import type { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { shellQuote } from '@shared/clipboard'
import { extractTar, ExtractAbortedError } from './tarExtract'

export interface CompressedSource {
  exec?: (command: string) => Promise<{ stdout: string; stderr: string; code: number | null }>
  execStream?: (command: string) => Promise<{ stdout: Readable; done: Promise<{ code: number | null; stderr: string }>; close(): void }>
}

export interface CompressedOptions {
  signal?: AbortSignal
  tempName?: boolean
  /** Shared progress of the queue item (bytes are uncompressed bytes written). */
  progress: { bytesDone: number; bytesTotal: number; filesDone: number; filesTotal: number; current?: string }
  emit: (force?: boolean) => void
}

export type CompressedResult = 'unsupported' | { files: number; skipped: number; errors: { path: string; message: string; transient?: boolean }[] }

/** The command run on the server (exported for tests). */
export function tarCommand(srcPath: string): string {
  const slash = srcPath.replace(/\/+$/, '').lastIndexOf('/')
  const parent = slash <= 0 ? '/' : srcPath.slice(0, slash)
  const name = srcPath.replace(/\/+$/, '').slice(slash + 1)
  return `tar -C ${shellQuote(parent)} -czf - -- ${shellQuote(name)}`
}

class CancelledError extends Error {
  constructor() {
    super('Operazione annullata')
    this.name = 'CopyCancelledError'
  }
}

export async function downloadCompressed(source: CompressedSource, srcPath: string, dst: string, o: CompressedOptions): Promise<CompressedResult> {
  if (!source.execStream) return 'unsupported'
  // size estimate for the progress bar (du -k is POSIX); the real total is known only at the end
  let estimate = 0
  if (source.exec) {
    const du = await source.exec(`du -sk -- ${shellQuote(srcPath)}`).catch(() => null)
    const kb = du && du.code === 0 ? parseInt(du.stdout, 10) : NaN
    if (Number.isFinite(kb)) estimate = kb * 1024
  }
  let es: Awaited<ReturnType<NonNullable<CompressedSource['execStream']>>>
  try {
    es = await source.execStream(tarCommand(srcPath))
  } catch {
    return 'unsupported' // the server refuses commands (SFTP-only account)
  }
  const base = o.progress.bytesTotal
  o.progress.bytesTotal = base + estimate
  o.emit(true)
  const gunzip = createGunzip()
  es.stdout.pipe(gunzip)
  es.stdout.on('error', (e) => gunzip.destroy(e))
  const onAbort = (): void => {
    es.close()
    gunzip.destroy(new ExtractAbortedError())
  }
  o.signal?.addEventListener('abort', onAbort, { once: true })
  let written = 0
  let files = 0
  try {
    const res = await extractTar(gunzip, dst, {
      strip: 1,
      signal: o.signal,
      tempName: o.tempName,
      onFile: (rel) => {
        files++
        o.progress.filesTotal++
        o.progress.filesDone++
        o.progress.current = rel.slice(rel.lastIndexOf('/') + 1)
        o.emit()
      },
      onBytes: (n) => {
        written += n
        o.progress.bytesDone += n
        o.progress.bytesTotal = base + Math.max(estimate, written)
        o.emit()
      }
    })
    const { code, stderr } = await es.done
    // the estimate is replaced by what really arrived
    o.progress.bytesTotal = base + written
    o.emit(true)
    const errors = [...res.errors]
    // GNU tar: 1 = some file changed while being read (still copied), 2 = some files could not be read
    if (code !== null && code >= 2) {
      const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean)
      for (const l of lines.slice(0, 20)) errors.push({ path: srcPath, message: l.replace(/^tar: /, '') })
      if (!lines.length) errors.push({ path: srcPath, message: `tar: uscita ${code}` })
    }
    return { files: res.files, skipped: res.skipped, errors }
  } catch (e) {
    es.close()
    if (o.signal?.aborted || e instanceof ExtractAbortedError) throw new CancelledError()
    const { code, stderr } = await Promise.race([es.done, new Promise<{ code: null; stderr: string }>((r) => setTimeout(() => r({ code: null, stderr: '' }), 3000))])
    if (files === 0 && (code === 127 || /not found|non trovato|unknown option|invalid option/i.test(stderr))) {
      await fs.rmdir(dst).catch(() => undefined) // only if still empty
      o.progress.bytesTotal = base
      return 'unsupported' // no tar on the server
    }
    if (code !== null && code !== 0 && files === 0) {
      return { files: 0, skipped: 0, errors: [{ path: srcPath, message: stderr.trim().replace(/^tar: /, '') || `tar: uscita ${code}` }] }
    }
    // the stream broke halfway (connection lost): worth retrying
    const err = new Error(`connessione interrotta durante il download compresso: ${(e as Error).message}`) as Error & { level?: string }
    err.level = 'client-socket'
    throw err
  } finally {
    o.signal?.removeEventListener('abort', onAbort)
  }
}
