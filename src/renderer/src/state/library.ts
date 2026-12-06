import { useSyncExternalStore } from 'react'
import type { SavedState, VaultStatus } from '@shared/ipc'

/** Saved sessions + vault state, shared by the sidebar and the dialogs. */
interface LibraryState {
  saved: SavedState
  vault: VaultStatus
  loaded: boolean
}

let current: LibraryState = { saved: { folders: [], sessions: [] }, vault: { state: 'none', remembered: false, secrets: 0 }, loaded: false }
const listeners = new Set<() => void>()
const emit = (): void => listeners.forEach((l) => l())

export async function loadLibrary(): Promise<void> {
  const [saved, vault] = await Promise.all([window.workbench.invoke('saved:list'), window.workbench.invoke('vault:status')])
  current = { saved, vault, loaded: true }
  emit()
}

export function setSaved(saved: SavedState): void {
  current = { ...current, saved }
  emit()
}

export async function refreshVault(): Promise<VaultStatus> {
  const vault = await window.workbench.invoke('vault:status')
  // hasSecret flags can change with the vault (reset): reload sessions too
  const saved = await window.workbench.invoke('saved:list')
  current = { ...current, vault, saved }
  emit()
  return vault
}

export function useLibrary(): LibraryState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => current
  )
}

export function getLibrary(): LibraryState {
  return current
}

export function cleanIpcError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  return msg.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')
}
