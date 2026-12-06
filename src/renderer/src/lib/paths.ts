import type { FsRef } from '@shared/ipc'

export type Sep = '/' | '\\'

export const sepOf = (ref: FsRef): Sep => (ref.kind === 'local' ? '\\' : '/')

export function fsKey(ref: FsRef): string {
  return ref.kind === 'local' ? 'local' : `remote:${ref.sessionId}`
}

export function joinPath(sep: Sep, dir: string, name: string): string {
  if (sep === '/') return dir === '/' ? `/${name}` : `${dir.replace(/\/+$/, '')}/${name}`
  if (dir === '') return name // drives list: "C:" -> handled by entry.path
  return dir.endsWith('\\') ? `${dir}${name}` : `${dir}\\${name}`
}

/** Parent folder; for local drive roots the parent is "" (the drives list). Returns null at the top. */
export function parentPath(sep: Sep, path: string): string | null {
  if (sep === '/') {
    if (path === '/' || path === '') return null
    const p = path.replace(/\/+$/, '')
    const i = p.lastIndexOf('/')
    return i <= 0 ? '/' : p.slice(0, i)
  }
  if (path === '') return null
  if (/^[a-zA-Z]:\\?$/.test(path)) return ''
  const p = path.replace(/\\+$/, '')
  const i = p.lastIndexOf('\\')
  if (i < 0) return ''
  const parent = p.slice(0, i)
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}\\` : parent
}

export interface Crumb {
  label: string
  path: string
}

export function crumbs(sep: Sep, path: string): Crumb[] {
  if (sep === '/') {
    const out: Crumb[] = [{ label: '/', path: '/' }]
    let acc = ''
    for (const part of path.split('/').filter(Boolean)) {
      acc += `/${part}`
      out.push({ label: part, path: acc })
    }
    return out
  }
  const out: Crumb[] = [{ label: 'Questo PC', path: '' }]
  if (!path) return out
  const parts = path.split('\\').filter(Boolean)
  let acc = ''
  parts.forEach((part, i) => {
    acc = i === 0 ? `${part}\\` : joinPath('\\', acc, part)
    out.push({ label: part, path: acc })
  })
  return out
}

export function basename(sep: Sep, path: string): string {
  const p = path.replace(sep === '/' ? /\/+$/ : /\\+$/, '')
  return p.slice(p.lastIndexOf(sep) + 1) || p
}

/** A name typed by the user must not contain separators (or be "." / ".."). */
export function validName(sep: Sep, name: string): string | null {
  const n = name.trim()
  if (!n || n === '.' || n === '..') return 'Nome non valido'
  if (n.includes('/') || (sep === '\\' && /[\\:*?"<>|]/.test(n))) return 'Il nome contiene caratteri non ammessi'
  return null
}
