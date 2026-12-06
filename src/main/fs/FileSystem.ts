import type { Readable, Writable } from 'node:stream'
import type { DirListing, FileEntry } from '@shared/ipc'

/** Common operations for local and remote file systems. */
export interface FileSystem {
  readonly separator: '/' | '\\'
  home(): Promise<string>
  list(path: string): Promise<DirListing>
  stat(path: string): Promise<FileEntry>
  mkdir(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  /** Deletes files and folders (recursively). Refuses roots. */
  delete(paths: string[]): Promise<void>
  chmod(paths: string[], mode: number, recursive: boolean): Promise<void>
  /** Folder names completing `partial` (for the editable path field). */
  complete(partial: string): Promise<string[]>
  /** Stream for reading a file (follows links). */
  readStream(path: string, start?: number): Promise<Readable>
  /** Stream for writing a file; 'wx' fails if it exists. Resolve the write by waiting for 'close'. */
  writeStream(path: string, flags: 'w' | 'wx' | 'r+', start?: number): Promise<Writable>
  /** Sets the modification time (ms since epoch). */
  setMtime(path: string, mtime: number): Promise<void>
}

/** Run `fn` over `items` with at most `limit` in flight. Keeps order of results. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

export class UnsafeDeleteError extends Error {
  constructor(path: string) {
    super(`Refusing to delete "${path}": it is a root or empty path`)
    this.name = 'UnsafeDeleteError'
  }
}
