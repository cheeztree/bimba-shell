import { useSyncExternalStore } from 'react'
import { DEFAULT_SETTINGS, type LayoutSettings, type Settings } from '@shared/ipc'

let current: Settings = DEFAULT_SETTINGS
const listeners = new Set<() => void>()
let saveTimer: ReturnType<typeof setTimeout> | undefined

export async function loadSettings(): Promise<void> {
  current = await window.workbench.invoke('settings:get')
  listeners.forEach((l) => l())
}

export function updateSettings(fn: (s: Settings) => Settings): void {
  current = fn(current)
  listeners.forEach((l) => l())
  // debounce disk writes (dragging a splitter fires many updates)
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void window.workbench.invoke('settings:set', current), 300)
}

export function updateLayout(patch: Partial<LayoutSettings>): void {
  updateSettings((s) => ({ ...s, layout: { ...s.layout, ...patch } }))
}

/** Current settings outside React (read at the moment of use). */
export const getSettings = (): Settings => current

export function useSettings(): Settings {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => current
  )
}
