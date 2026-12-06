// Pure clipboard/transfer helpers shared by main and renderer. No I/O here: everything is unit-tested.

export type ParsedPath = { kind: 'local'; path: string } | { kind: 'remote'; path: string; host?: string; user?: string; port?: number }

const WIN_ABS = /^(?:[a-zA-Z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/
const WIN_DRIVE_ONLY = /^[a-zA-Z]:$/

/**
 * Interprets clipboard text as a path to open, like WinSCP does when you paste a path.
 * Accepts one line only: Windows paths (C:\x, C:/x, \\server\share), POSIX paths (/x, ~/x),
 * file:// URLs and sftp:// / scp:// URLs. Surrounding quotes and whitespace are ignored.
 * Returns null for anything else (multi-line text, relative paths, plain words).
 */
export function parseClipboardPath(text: string): ParsedPath | null {
  let t = (text ?? '').trim()
  if (!t || /[\r\n]/.test(t) || t.length > 32_767) return null
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) t = t.slice(1, -1).trim()
  if (!t) return null

  const url = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(t)
  if (url) {
    const scheme = url[1].toLowerCase()
    const rest = url[2]
    if (scheme === 'file') {
      // file:///C:/dir, file://server/share/dir (UNC), file:///home/x is not meaningful locally on Windows
      const m = /^([^/]*)(\/.*)?$/.exec(rest)
      if (!m) return null
      const host = m[1]
      const p = safeDecode(m[2] ?? '/')
      if (p === null) return null
      if (host && host.toLowerCase() !== 'localhost') return { kind: 'local', path: `\\\\${host}${p.replace(/\//g, '\\')}` }
      const drive = /^\/([a-zA-Z]:)(\/.*)?$/.exec(p)
      if (drive) return { kind: 'local', path: `${drive[1].toUpperCase()}${(drive[2] ?? '/').replace(/\//g, '\\')}` }
      return { kind: 'remote', path: p }
    }
    if (scheme === 'sftp' || scheme === 'scp') {
      const m = /^(?:([^@/]*)@)?(\[[^\]]+\]|[^:/]+)(?::(\d+))?(\/.*)?$/.exec(rest)
      if (!m) return null
      const p = safeDecode(m[4] ?? '/')
      if (p === null) return null
      const user = m[1] ? safeDecode(m[1].split(';')[0]) ?? undefined : undefined
      return { kind: 'remote', path: p, host: m[2], user, port: m[3] ? Number(m[3]) : undefined }
    }
    return null
  }

  if (WIN_DRIVE_ONLY.test(t)) return { kind: 'local', path: `${t.toUpperCase()}\\` }
  if (WIN_ABS.test(t)) {
    const path = t.replace(/\//g, '\\')
    return { kind: 'local', path: /^[a-z]:/.test(path) ? path[0].toUpperCase() + path.slice(1) : path }
  }
  if (t.startsWith('/') || t === '~' || t.startsWith('~/')) return { kind: 'remote', path: t }
  return null
}

function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s)
  } catch {
    return null
  }
}

/** "a.txt" -> "a (1).txt", "dir" -> "dir (1)", ".bashrc" -> ".bashrc (1)", "a.tar.gz" -> "a (1).tar.gz". */
export function numberedName(name: string, n: number): string {
  const ext = extensionOf(name)
  const base = name.slice(0, name.length - ext.length)
  return `${base} (${n})${ext}`
}

function extensionOf(name: string): string {
  if (name.startsWith('.') && name.indexOf('.', 1) === -1) return '' // dotfile without extension
  const m = /(\.tar)?\.[^.\s]{1,10}$/i.exec(name)
  if (!m || m.index === 0) return ''
  return m[0]
}

/**
 * First free name for `name` given the names already taken in the destination folder.
 * `caseInsensitive` must be true for Windows destinations.
 */
export function uniqueName(name: string, taken: Iterable<string>, caseInsensitive = false): string {
  const key = (s: string): string => (caseInsensitive ? s.toLowerCase() : s)
  const set = new Set<string>()
  for (const t of taken) set.add(key(t))
  if (!set.has(key(name))) return name
  for (let i = 1; i < 100_000; i++) {
    const candidate = numberedName(name, i)
    if (!set.has(key(candidate))) return candidate
  }
  throw new Error(`No free name for ${name}`)
}

export type ConflictAction = 'overwrite' | 'skip' | 'rename' | 'newer'

/**
 * Tolerance for "overwrite if newer": SFTP v3 carries seconds and FAT has 2 s resolution,
 * so files within 2 s are considered equally old.
 */
export const MTIME_TOLERANCE_MS = 2000

/** Final decision for one conflicting file once the user has picked an action. */
export function decideConflict(action: ConflictAction, src: { mtime: number }, dst: { mtime: number }): 'overwrite' | 'skip' | 'rename' {
  if (action === 'newer') return src.mtime > dst.mtime + MTIME_TOLERANCE_MS ? 'overwrite' : 'skip'
  return action
}

/** Quotes one argument for a POSIX shell (sh, bash, zsh, dash). Safe for any byte except NUL. */
export function shellQuote(arg: string): string {
  if (arg.includes('\0')) throw new Error('NUL byte in shell argument')
  if (/^[A-Za-z0-9_\-./=:@%+,]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * Server-side copy/move of one item for same-server remote pastes.
 * - copy to a new name:          cp -a -- SRC DST
 * - copy merging an existing dir: cp -a -- SRC/. DST
 * - move to a new name:          mv -- SRC DST
 * - move overwriting a file:     mv -f -- SRC DST
 * - move merging an existing dir: cp -a -- SRC/. DST && rm -rf -- SRC
 * Paths must be absolute: relative ones depend on the server's cwd.
 */
export function remoteCopyCommand(op: 'copy' | 'move', src: string, dst: string, mode: 'new' | 'overwrite-file' | 'merge-dir'): string {
  for (const p of [src, dst]) if (!p.startsWith('/')) throw new Error(`Remote path must be absolute: ${p}`)
  if (src.replace(/\/+$/, '') === '' || src.replace(/\/+$/, '') === '/') throw new Error('Refusing to copy or move "/"')
  const s = shellQuote(src)
  const d = shellQuote(dst)
  if (mode === 'merge-dir') {
    const contents = shellQuote(`${src.replace(/\/+$/, '')}/.`)
    return op === 'copy' ? `cp -a -- ${contents} ${d}` : `cp -a -- ${contents} ${d} && rm -rf -- ${s}`
  }
  if (op === 'copy') return `cp -a -- ${s} ${d}`
  return mode === 'overwrite-file' ? `mv -f -- ${s} ${d}` : `mv -- ${s} ${d}`
}

/** True if `child` is `parent` or inside it (copying a folder into itself must be refused). */
export function isSameOrInside(parent: string, child: string, sep: '/' | '\\'): boolean {
  const norm = (p: string): string => {
    const s = p.replace(/[\\/]+$/, '')
    return sep === '\\' ? s.replace(/\//g, '\\').toLowerCase() : s
  }
  const a = norm(parent)
  const b = norm(child)
  return b === a || b.startsWith(a + sep)
}
