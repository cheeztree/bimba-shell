import type { FileEntry } from '@shared/ipc'

const nf1 = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 })

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${nf1.format(v)} ${units[u]}`
}

const df = new Intl.DateTimeFormat('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
export function formatDate(ms: number): string {
  return ms ? df.format(ms).replace(',', '') : ''
}

export function permString(e: Pick<FileEntry, 'type' | 'mode'>): string {
  if (e.mode === undefined) return ''
  const t = e.type === 'dir' ? 'd' : e.type === 'link' ? 'l' : '-'
  let s = t
  for (const shift of [6, 3, 0]) {
    const b = (e.mode >> shift) & 7
    s += (b & 4 ? 'r' : '-') + (b & 2 ? 'w' : '-') + (b & 1 ? 'x' : '-')
  }
  return s
}

export function typeLabel(e: FileEntry): string {
  if (e.type === 'dir') return 'Cartella'
  if (e.type === 'link') return e.targetType === 'dir' ? 'Link a cartella' : e.targetType === 'broken' ? 'Link rotto' : 'Link'
  const dot = e.name.lastIndexOf('.')
  return dot > 0 ? e.name.slice(dot + 1).toUpperCase() : 'File'
}

export const isDirLike = (e: FileEntry): boolean => e.type === 'dir' || (e.type === 'link' && e.targetType === 'dir')
