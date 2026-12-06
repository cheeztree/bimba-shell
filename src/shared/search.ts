// File search in a folder tree (local or remote, over SFTP): by name, type and date.
import type { FileEntry, FsRef } from './ipc'

export interface SearchQuery {
  /** Folder to search in (included). */
  root: string
  /** "*.log;*.conf" or a piece of the name ("nginx"); empty = everything. Case-insensitive. */
  mask: string
  kind: 'any' | 'file' | 'dir'
  /** Only entries modified in the last N days (0 = any time). */
  modifiedDays: number
  /** Look into hidden files and folders (.git, .cache…). */
  hidden: boolean
}

export type SearchRunState = 'running' | 'done' | 'cancelled' | 'limit' | 'error'

export interface SearchUpdate {
  id: string
  ref: FsRef
  /** New results since the previous update. */
  hits: FileEntry[]
  dirs: number
  /** Folders that could not be read (permissions). */
  skipped: number
  /** Folder being read now. */
  current?: string
  state: SearchRunState
  error?: string
}

/** Results stop here: a search that finds more is too broad to be useful. */
export const SEARCH_LIMIT = 5000

/** Name matcher for a mask: wildcards * and ?, ";" or "," between alternatives, no wildcard = "contains". */
export function compileMask(mask: string): (name: string) => boolean {
  const parts = mask
    .split(/[;,]/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (!parts.length) return () => true
  const tests = parts.map((p) => {
    if (!/[*?]/.test(p)) {
      const needle = p.toLowerCase()
      return (n: string): boolean => n.toLowerCase().includes(needle)
    }
    const re = new RegExp(
      '^' +
        p
          .split('')
          .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
          .join('') +
        '$',
      'is'
    )
    return (n: string): boolean => re.test(n)
  })
  return (name) => tests.some((t) => t(name))
}

/** Does an entry satisfy the query (name, type, date)? `now` for tests. */
export function matchesQuery(e: FileEntry, q: SearchQuery, nameTest: (n: string) => boolean, now = Date.now()): boolean {
  const isDir = e.type === 'dir' || (e.type === 'link' && e.targetType === 'dir')
  if (q.kind === 'file' && isDir) return false
  if (q.kind === 'dir' && !isDir) return false
  if (q.modifiedDays > 0 && e.mtime < now - q.modifiedDays * 86400_000) return false
  return nameTest(e.name)
}
