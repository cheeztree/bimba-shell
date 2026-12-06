// Folder synchronization (WinSCP style): compare a local and a remote tree, preview, then transfer.
// Also "keep remote folder up to date": watch a local folder and upload every change.

export type SyncDirection = 'upload' | 'download' | 'both'
/** mtime = copy when the source is newer; mtime-size = also when the size differs; size = only by size. */
export type SyncCompare = 'mtime' | 'mtime-size' | 'size'

export interface SyncOptions {
  localRoot: string
  remoteRoot: string
  direction: SyncDirection
  compare: SyncCompare
  /** Delete on the target what is not in the source (mirror). Not used with 'both'. */
  deleteExtra: boolean
  /** Names to leave out, in any folder: "*.tmp;.git;node_modules". */
  exclude: string
  hidden: boolean
}

export const DEFAULT_EXCLUDE = '.git;node_modules;*.tmp;~$*;*.swp;Thumbs.db;desktop.ini'

export interface SyncInfo {
  isDir: boolean
  size: number
  /** ms since epoch */
  mtime: number
}

export type SyncActionKind = 'upload' | 'download' | 'delete-remote' | 'delete-local' | 'conflict'

export interface SyncAction {
  /** Path relative to both roots, with "/" separators. */
  rel: string
  kind: SyncActionKind
  isDir: boolean
  /** new = missing on the other side; newer / different = by the chosen criteria; orphan = only on the target; type = file vs folder. */
  reason: 'new' | 'newer' | 'different' | 'orphan' | 'type' | 'same-time'
  local?: SyncInfo
  remote?: SyncInfo
}

export interface SyncExecuteResult {
  transfers: number
  deleted: number
  errors: string[]
}

/** State of a "keep up to date" watcher. */
export interface SyncWatch {
  id: string
  sessionId: string
  localRoot: string
  remoteRoot: string
  deleteExtra: boolean
  state: 'watching' | 'stopped' | 'error'
  uploads: number
  deletes: number
  lastFile?: string
  lastAt?: number
  error?: string
}

/** SFTP keeps whole seconds, FAT two: times this close count as equal. */
const TIME_SLACK = 2000

const parentOf = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')

/**
 * What to do to bring the target in line with the source. Children of a folder that is copied or deleted
 * as a whole are not listed. Pure: works on flat maps of relative paths.
 */
export function compareTrees(local: Map<string, SyncInfo>, remote: Map<string, SyncInfo>, opts: Pick<SyncOptions, 'direction' | 'compare' | 'deleteExtra'>): SyncAction[] {
  const out: SyncAction[] = []
  const whole = new Set<string>() // folders handled as a whole
  const coveredBy = (rel: string): boolean => {
    for (let p = parentOf(rel); p; p = parentOf(p)) if (whole.has(p)) return true
    return false
  }
  const rels = [...new Set([...local.keys(), ...remote.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const up = opts.direction === 'upload'
  const both = opts.direction === 'both'

  for (const rel of rels) {
    if (coveredBy(rel)) continue
    const l = local.get(rel)
    const r = remote.get(rel)
    const src = up ? l : r
    const dst = up ? r : l
    const copy: SyncActionKind = up ? 'upload' : 'download'
    const add = (a: Omit<SyncAction, 'rel' | 'local' | 'remote'>): void => {
      out.push({ rel, ...a, ...(l ? { local: l } : {}), ...(r ? { remote: r } : {}) })
      if (a.isDir && a.kind !== 'conflict') whole.add(rel)
    }

    if (both) {
      if (l && !r) add({ kind: 'upload', isDir: l.isDir, reason: 'new' })
      else if (r && !l) add({ kind: 'download', isDir: r.isDir, reason: 'new' })
      else if (l && r) {
        if (l.isDir !== r.isDir) add({ kind: 'conflict', isDir: false, reason: 'type' })
        else if (!l.isDir) {
          const dt = l.mtime - r.mtime
          if (dt > TIME_SLACK) add({ kind: 'upload', isDir: false, reason: 'newer' })
          else if (dt < -TIME_SLACK) add({ kind: 'download', isDir: false, reason: 'newer' })
          else if (l.size !== r.size && opts.compare !== 'mtime') add({ kind: 'conflict', isDir: false, reason: 'same-time' })
        }
      }
      continue
    }

    if (src && !dst) add({ kind: copy, isDir: src.isDir, reason: 'new' })
    else if (dst && !src) {
      if (opts.deleteExtra) add({ kind: up ? 'delete-remote' : 'delete-local', isDir: dst.isDir, reason: 'orphan' })
    } else if (src && dst) {
      if (src.isDir !== dst.isDir) add({ kind: 'conflict', isDir: false, reason: 'type' })
      else if (!src.isDir) {
        const newer = src.mtime - dst.mtime > TIME_SLACK
        const sizeDiff = src.size !== dst.size
        if (opts.compare === 'mtime' && newer) add({ kind: copy, isDir: false, reason: 'newer' })
        else if (opts.compare === 'mtime-size' && (newer || sizeDiff)) add({ kind: copy, isDir: false, reason: newer ? 'newer' : 'different' })
        else if (opts.compare === 'size' && sizeDiff) add({ kind: copy, isDir: false, reason: 'different' })
      }
    }
  }
  return out
}

/** Name filter for exclusions (same syntax as the search mask, but an empty mask excludes nothing). */
export function excludeTest(mask: string): (name: string) => boolean {
  const parts = mask
    .split(/[;,]/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  if (!parts.length) return () => false
  const res = parts.map((p) =>
    /[*?]/.test(p)
      ? new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 's')
      : null
  )
  return (name) => {
    const n = name.toLowerCase()
    return parts.some((p, i) => (res[i] ? res[i]!.test(n) : n === p))
  }
}
