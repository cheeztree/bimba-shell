// "Keep remote folder up to date" watchers, mirrored from the main process.
import { useSyncExternalStore } from 'react'
import type { SyncWatch } from '@shared/sync'

let watches: SyncWatch[] = []
const listeners = new Set<() => void>()
const set = (w: SyncWatch[]): void => {
  watches = w
  listeners.forEach((l) => l())
}

let loaded = false
function load(): void {
  if (loaded) return
  loaded = true
  window.workbench.on('sync:watch', (w) => {
    // stopped watchers stay listed only if they stopped by themselves (to show why)
    const rest = watches.filter((x) => x.id !== w.id)
    set(w.state === 'stopped' && !w.error ? rest : [...rest, w].sort((a, b) => a.localRoot.localeCompare(b.localRoot)))
  })
  void window.workbench.invoke('sync:watchList').then((list) => set(list))
}

export function useSyncWatches(): SyncWatch[] {
  load()
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => watches
  )
}

/** Drops a watcher that stopped by itself (session closed, error) from the list. */
export function dismissWatch(id: string): void {
  set(watches.filter((w) => w.id !== id))
}
