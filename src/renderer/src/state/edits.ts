// Mirror of the files open in the external editor (main process EditorService).
import { useSyncExternalStore } from 'react'
import type { EditedFile } from '@shared/ipc'
import { invalidate } from './dirCache'

let files: EditedFile[] = []
const listeners = new Set<() => void>()
let started = false

function publish(next: EditedFile[]): void {
  files = next
  listeners.forEach((l) => l())
}

const parentOf = (p: string): string => p.slice(0, p.lastIndexOf('/')) || '/'

export function startEditSync(): void {
  if (started) return
  started = true
  void window.workbench.invoke('edit:list').then((list) => publish(list))
  window.workbench.on('edit:update', (f) => {
    const prev = files.find((x) => x.id === f.id)
    // an upload landed: the remote panel showing that folder gets the new size/date
    if (prev && f.uploads > prev.uploads) invalidate({ kind: 'remote', sessionId: f.sessionId }, parentOf(f.remotePath))
    publish(prev ? files.map((x) => (x.id === f.id ? f : x)) : [...files, f])
  })
  window.workbench.on('edit:removed', ({ id }) => publish(files.filter((x) => x.id !== id)))
}

export function useEdits(): EditedFile[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => files
  )
}
