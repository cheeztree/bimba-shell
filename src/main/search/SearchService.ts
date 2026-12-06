import { randomUUID } from 'node:crypto'
import type { FileEntry, FsRef } from '@shared/ipc'
import { compileMask, matchesQuery, SEARCH_LIMIT, type SearchQuery, type SearchUpdate } from '@shared/search'
import type { FileSystem } from '../fs/FileSystem'

export interface SearchDeps {
  fsFor: (ref: FsRef) => FileSystem
  emit: (u: SearchUpdate) => void
  /** Folders read at the same time (SFTP round trips overlap). */
  concurrency?: number
  /** How often results are sent to the window. */
  flushMs?: number
}

interface Run {
  cancelled: boolean
}

/**
 * Walks a folder tree with the file system's own list() (so it works over plain SFTP, with no shell
 * on the server) and streams what matches. Links to folders are listed but not followed: no loops.
 */
export class SearchService {
  private runs = new Map<string, Run>()

  constructor(private readonly deps: SearchDeps) {}

  start(ref: FsRef, query: SearchQuery): string {
    const id = randomUUID()
    const run: Run = { cancelled: false }
    this.runs.set(id, run)
    void this.walk(id, run, ref, query).finally(() => this.runs.delete(id))
    return id
  }

  cancel(id: string): void {
    const run = this.runs.get(id)
    if (run) run.cancelled = true
  }

  cancelAll(): void {
    for (const r of this.runs.values()) r.cancelled = true
  }

  private async walk(id: string, run: Run, ref: FsRef, q: SearchQuery): Promise<void> {
    const fs = this.deps.fsFor(ref)
    const test = compileMask(q.mask)
    const now = Date.now()
    let pending: FileEntry[] = []
    let found = 0
    let dirs = 0
    let skipped = 0
    let current: string | undefined
    let firstError: string | undefined
    const send = (state: SearchUpdate['state'], error?: string): void => {
      this.deps.emit({ id, ref, hits: pending, dirs, skipped, current: state === 'running' ? current : undefined, state, error })
      pending = []
    }
    const timer = setInterval(() => send('running'), this.deps.flushMs ?? 200)

    const queue: string[] = [q.root]
    let active = 0
    let limit = false
    try {
      await new Promise<void>((resolve) => {
        const pump = (): void => {
          if (run.cancelled || limit) {
            if (active === 0) resolve()
            return
          }
          while (active < (this.deps.concurrency ?? 4) && queue.length) {
            const dir = queue.shift()!
            active++
            current = dir
            fs.list(dir).then(
              (listing) => {
                dirs++
                for (const e of listing.entries) {
                  if (!q.hidden && e.hidden) continue
                  if (matchesQuery(e, q, test, now)) {
                    if (found >= SEARCH_LIMIT) {
                      limit = true
                      break
                    }
                    pending.push(e)
                    found++
                  }
                  if (e.type === 'dir') queue.push(e.path)
                }
              },
              (err: Error) => {
                // the starting folder itself must be readable; below it, unreadable folders are skipped
                if (dir === q.root) firstError = err.message
                else skipped++
              }
            ).finally(() => {
              active--
              pump()
            })
          }
          if (active === 0 && !queue.length) resolve()
        }
        pump()
      })
    } finally {
      clearInterval(timer)
    }
    if (firstError) send('error', firstError)
    else send(run.cancelled ? 'cancelled' : limit ? 'limit' : 'done')
  }
}
