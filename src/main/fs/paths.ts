import { posix, win32 } from 'node:path'

/** POSIX path helpers for remote paths (never use node:path default on Windows for these). */
export const remotePath = {
  join: (...parts: string[]): string => posix.join(...parts),
  dirname: (p: string): string => posix.dirname(p),
  basename: (p: string): string => posix.basename(p),
  normalize: (p: string): string => {
    const n = posix.normalize(p || '/')
    return n.length > 1 ? n.replace(/\/+$/, '') : n
  },
  /**
   * True for anything that must never be deleted recursively: the root ("/", "//", "/..")
   * and relative paths ("", ".", "foo"), which depend on the server's current directory.
   */
  isRoot: (p: string): boolean => {
    const t = (p ?? '').trim()
    if (!t.startsWith('/')) return true
    return posix.normalize(t) === '/'
  }
}

const ABSOLUTE_WIN = /^([a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/

export const localPath = {
  join: (...parts: string[]): string => win32.join(...parts),
  dirname: (p: string): string => win32.dirname(p),
  basename: (p: string): string => win32.basename(p),
  normalize: (p: string): string => win32.normalize(p),
  /**
   * True for drive roots (C:\), UNC share roots (\\server\share\) and anything not absolute:
   * "", ".", "C:" and "C:foo" are relative to a current directory.
   */
  isRoot: (p: string): boolean => {
    const t = (p ?? '').trim()
    if (!ABSOLUTE_WIN.test(t)) return true
    const n = win32.normalize(t)
    const strip = (s: string): string => s.replace(/[\\/]+$/, '').toLowerCase()
    return strip(n) === strip(win32.parse(n).root)
  }
}
