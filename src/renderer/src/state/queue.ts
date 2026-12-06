// Mirror of the main-process transfer queue, plus panel refresh when transfers land.
import { useSyncExternalStore } from 'react'
import type { QueueItem } from '@shared/ipc'
import { invalidate } from './dirCache'

let items: QueueItem[] = []
const listeners = new Set<() => void>()
const lastRefresh = new Map<string, number>()
let started = false

function publish(next: QueueItem[]): void {
  items = next
  listeners.forEach((l) => l())
}

/** Refresh the affected folders: at the end, and every ~1.5 s while files are landing. */
function refreshFolders(prev: QueueItem | undefined, item: QueueItem): void {
  const finished = item.state !== prev?.state && (item.state === 'done' || item.state === 'error' || item.state === 'cancelled' || item.state === 'paused')
  const landing = item.state === 'running' && item.filesDone > (prev?.filesDone ?? 0) && Date.now() - (lastRefresh.get(item.id) ?? 0) > 1500
  if (!finished && !landing) return
  lastRefresh.set(item.id, Date.now())
  const targets = finished ? item.refresh : item.refresh.slice(0, 1) // while running: destination only
  for (const r of targets) invalidate(r.ref, r.path)
}

export function startQueueSync(): () => void {
  if (started) return () => {}
  started = true
  void window.workbench.invoke('queue:list').then((list) => publish(list))
  const offUpdate = window.workbench.on('queue:update', (item) => {
    const i = items.findIndex((x) => x.id === item.id)
    refreshFolders(i >= 0 ? items[i] : undefined, item)
    publish(i >= 0 ? items.map((x, j) => (j === i ? item : x)) : [...items, item])
  })
  const offRemoved = window.workbench.on('queue:removed', ({ ids }) => {
    const gone = new Set(ids)
    ids.forEach((id) => lastRefresh.delete(id))
    publish(items.filter((x) => !gone.has(x.id)))
  })
  return () => {
    started = false
    offUpdate()
    offRemoved()
  }
}

/** Re-read the whole list (after reordering, the order matters). */
export async function reloadQueue(): Promise<void> {
  publish(await window.workbench.invoke('queue:list'))
}

export function useQueue(): QueueItem[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => items
  )
}
