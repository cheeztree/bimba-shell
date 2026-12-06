import { randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import type { FsRef, SessionId, TransferRequest } from '@shared/ipc'
import { compareTrees, excludeTest, type SyncAction, type SyncExecuteResult, type SyncInfo, type SyncOptions, type SyncWatch } from '@shared/sync'
import { mapLimit, type FileSystem } from '../fs/FileSystem'

export interface SyncDeps {
  fsFor: (ref: FsRef) => FileSystem
  /** Puts a copy in the transfer queue (existing files are overwritten). */
  transfer: (req: TransferRequest, title: string) => void
  emitWatch: (w: SyncWatch) => void
  /** Quiet time after the last change before uploading (watchers). */
  settleMs?: number
}

const LOCAL: FsRef = { kind: 'local' }
const remoteRef = (sessionId: SessionId): FsRef => ({ kind: 'remote', sessionId })

/** Joins a root and a "/"-separated relative path in the file system's own syntax. */
function at(fs: FileSystem, root: string, rel: string): string {
  if (!rel) return root
  const sep = fs.separator
  const tail = sep === '/' ? rel : rel.split('/').join('\\')
  return root.endsWith(sep) ? root + tail : root + sep + tail
}
const parentRel = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
const nameOf = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1)

/** Flat map of everything under root (relative "/" paths). Links are taken as what they point to, folders are not followed. */
async function scan(fs: FileSystem, root: string, skip: (name: string) => boolean, hidden: boolean): Promise<Map<string, SyncInfo>> {
  const out = new Map<string, SyncInfo>()
  let level = ['']
  while (level.length) {
    const next: string[] = []
    await mapLimit(level, 4, async (rel) => {
      const listing = await fs.list(at(fs, root, rel))
      for (const e of listing.entries) {
        if (skip(e.name) || (!hidden && e.hidden)) continue
        if (e.type === 'other' || (e.type === 'link' && e.targetType === 'broken')) continue
        const r = rel ? `${rel}/${e.name}` : e.name
        const isDir = e.type === 'dir' || (e.type === 'link' && e.targetType === 'dir')
        out.set(r, { isDir, size: isDir ? 0 : e.size, mtime: e.mtime })
        if (e.type === 'dir') next.push(r)
      }
    })
    level = next
  }
  return out
}

interface Watcher {
  info: SyncWatch
  exclude: (name: string) => boolean
  watcher: FSWatcher
  changed: Set<string>
  timer?: NodeJS.Timeout
  busy: Promise<void>
}

export class SyncService {
  private watchers = new Map<string, Watcher>()

  constructor(private readonly deps: SyncDeps) {}

  /** Compares the two trees; nothing changes. */
  async compare(sessionId: SessionId, opts: SyncOptions): Promise<SyncAction[]> {
    const skip = excludeTest(opts.exclude)
    const lfs = this.deps.fsFor(LOCAL)
    const rfs = this.deps.fsFor(remoteRef(sessionId))
    const [l, r] = await Promise.all([
      scan(lfs, opts.localRoot, skip, opts.hidden).catch((e: Error) => {
        throw new Error(`Cartella locale non leggibile: ${e.message}`)
      }),
      scan(rfs, opts.remoteRoot, skip, opts.hidden).catch((e: Error) => {
        throw new Error(`Cartella remota non leggibile: ${e.message}`)
      })
    ])
    return compareTrees(l, r, opts)
  }

  /** Runs the chosen actions: deletions now, copies through the transfer queue (grouped by folder). */
  async execute(sessionId: SessionId, opts: Pick<SyncOptions, 'localRoot' | 'remoteRoot'>, actions: SyncAction[]): Promise<SyncExecuteResult> {
    const remote = remoteRef(sessionId)
    const lfs = this.deps.fsFor(LOCAL)
    const rfs = this.deps.fsFor(remote)
    const result: SyncExecuteResult = { transfers: 0, deleted: 0, errors: [] }

    for (const [kind, fs, root] of [
      ['delete-remote', rfs, opts.remoteRoot],
      ['delete-local', lfs, opts.localRoot]
    ] as const) {
      const paths = actions.filter((a) => a.kind === kind && a.rel).map((a) => at(fs, root, a.rel))
      if (!paths.length) continue
      try {
        await fs.delete(paths)
        result.deleted += paths.length
      } catch (e) {
        result.errors.push((e as Error).message)
      }
    }

    for (const [kind, from, to, fromFs, toFs, fromRoot, toRoot] of [
      ['upload', LOCAL, remote, lfs, rfs, opts.localRoot, opts.remoteRoot],
      ['download', remote, LOCAL, rfs, lfs, opts.remoteRoot, opts.localRoot]
    ] as const) {
      const byDir = new Map<string, string[]>()
      for (const a of actions) {
        if (a.kind !== kind || !a.rel) continue
        const dir = parentRel(a.rel)
        byDir.set(dir, [...(byDir.get(dir) ?? []), a.rel])
      }
      for (const [dir, rels] of byDir) {
        try {
          // a target folder that disappeared since the comparison is created again
          if (dir) await ensureDir(toFs, toRoot, dir)
          this.deps.transfer(
            { source: from, target: to, paths: rels.map((r) => at(fromFs, fromRoot, r)), destDir: at(toFs, toRoot, dir), move: false },
            `Sincronizza ${rels.length === 1 ? `"${nameOf(rels[0])}"` : `${rels.length} elementi`} ${kind === 'upload' ? '→ server' : '→ PC'}`
          )
          result.transfers++
        } catch (e) {
          result.errors.push((e as Error).message)
        }
      }
    }
    return result
  }

  // ---- keep remote folder up to date

  listWatches(): SyncWatch[] {
    return [...this.watchers.values()].map((w) => ({ ...w.info }))
  }

  startWatch(sessionId: SessionId, opts: Pick<SyncOptions, 'localRoot' | 'remoteRoot' | 'deleteExtra' | 'exclude' | 'hidden'>): SyncWatch {
    for (const w of this.watchers.values()) {
      if (w.info.sessionId === sessionId && w.info.localRoot.toLowerCase() === opts.localRoot.toLowerCase() && w.info.remoteRoot === opts.remoteRoot) {
        throw new Error('Questa cartella è già mantenuta aggiornata')
      }
    }
    const id = randomUUID()
    const info: SyncWatch = { id, sessionId, localRoot: opts.localRoot, remoteRoot: opts.remoteRoot, deleteExtra: opts.deleteExtra, state: 'watching', uploads: 0, deletes: 0 }
    const exclude = excludeTest(opts.exclude)
    const w: Watcher = { info, exclude, changed: new Set(), busy: Promise.resolve(), watcher: null as unknown as FSWatcher }
    try {
      w.watcher = watch(opts.localRoot, { recursive: true }, (_event, filename) => {
        if (!filename) return
        const rel = filename.toString().split(/[\\/]/).filter(Boolean).join('/')
        if (!rel || rel.split('/').some((part) => exclude(part) || (!opts.hidden && part.startsWith('.')))) return
        w.changed.add(rel)
        clearTimeout(w.timer)
        w.timer = setTimeout(() => {
          w.busy = w.busy.then(() => this.flush(w))
        }, this.deps.settleMs ?? 600)
      })
    } catch (e) {
      throw new Error(`Impossibile seguire ${opts.localRoot}: ${(e as Error).message}`)
    }
    w.watcher.on('error', (e) => {
      this.update(w, { state: 'error', error: e.message })
      this.stopWatch(id, false)
    })
    this.watchers.set(id, w)
    this.update(w)
    return { ...info }
  }

  stopWatch(id: string, emit = true): void {
    const w = this.watchers.get(id)
    if (!w) return
    clearTimeout(w.timer)
    w.watcher.close()
    this.watchers.delete(id)
    if (emit) this.update(w, { state: 'stopped' })
  }

  /** The session closed: its watchers stop. */
  sessionClosed(sessionId: SessionId): void {
    for (const w of [...this.watchers.values()]) {
      if (w.info.sessionId === sessionId) {
        this.update(w, { state: 'stopped', error: 'Sessione chiusa' })
        this.stopWatch(w.info.id, false)
      }
    }
  }

  stopAll(): void {
    for (const id of [...this.watchers.keys()]) this.stopWatch(id, false)
  }

  /** Uploads (or deletes on the server) what changed locally since the last flush. */
  private async flush(w: Watcher): Promise<void> {
    if (!this.watchers.has(w.info.id)) return
    const rels = [...w.changed].sort()
    w.changed.clear()
    const lfs = this.deps.fsFor(LOCAL)
    const remote = remoteRef(w.info.sessionId as SessionId)
    let rfs: FileSystem
    try {
      rfs = this.deps.fsFor(remote)
    } catch {
      return this.sessionClosed(w.info.sessionId as SessionId)
    }
    const { localRoot, remoteRoot } = w.info
    const done = new Set<string>()
    const under = (rel: string): boolean => {
      for (let p = rel; p; p = parentRel(p)) if (done.has(p)) return true
      return false
    }
    for (const rel of rels) {
      if (under(rel)) continue
      try {
        const local = await lfs.stat(at(lfs, localRoot, rel)).catch(() => null)
        const remotePath = at(rfs, remoteRoot, rel)
        const there = await rfs.stat(remotePath).catch(() => null)
        if (!local) {
          if (w.info.deleteExtra && there) {
            await rfs.delete([remotePath])
            done.add(rel)
            this.update(w, { deletes: w.info.deletes + 1, lastFile: rel, lastAt: Date.now(), error: undefined })
          }
          continue
        }
        const isDir = local.type === 'dir'
        if (isDir && there) continue // its files come as their own events
        if (!isDir && there && there.size === local.size && Math.abs(there.mtime - local.mtime) <= 2000) continue
        // the highest folder missing on the server goes as a whole
        let top = rel
        for (let p = parentRel(rel); p; p = parentRel(p)) {
          if (await rfs.stat(at(rfs, remoteRoot, p)).then(() => true, () => false)) break
          top = p
        }
        done.add(top)
        const dir = parentRel(top)
        this.deps.transfer(
          { source: LOCAL, target: remote, paths: [at(lfs, localRoot, top)], destDir: at(rfs, remoteRoot, dir), move: false },
          `Aggiornamento "${nameOf(top)}" → server`
        )
        this.update(w, { uploads: w.info.uploads + 1, lastFile: top, lastAt: Date.now(), error: undefined })
      } catch (e) {
        this.update(w, { error: `${rel}: ${(e as Error).message}` })
      }
    }
  }

  private update(w: Watcher, patch: Partial<SyncWatch> = {}): void {
    w.info = { ...w.info, ...patch }
    this.deps.emitWatch({ ...w.info })
  }
}

/** Creates root/rel folder by folder if missing. */
async function ensureDir(fs: FileSystem, root: string, rel: string): Promise<void> {
  let cur = ''
  for (const part of rel.split('/')) {
    cur = cur ? `${cur}/${part}` : part
    const p = at(fs, root, cur)
    const st = await fs.stat(p).catch(() => null)
    if (!st) await fs.mkdir(p)
  }
}
