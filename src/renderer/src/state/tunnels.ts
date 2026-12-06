// SSH tunnels: definitions (tunnels.json) + live state pushed by the main process.
import { useSyncExternalStore } from 'react'
import type { Tunnel, TunnelInput, TunnelState } from '@shared/tunnels'

interface TunnelsStore {
  tunnels: Tunnel[]
  states: Record<string, TunnelState>
}

let state: TunnelsStore = { tunnels: [], states: {} }
const listeners = new Set<() => void>()
const set = (patch: Partial<TunnelsStore>): void => {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

export function useTunnels(): TunnelsStore {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => state
  )
}

let loaded = false
/** Loads the list once and follows state changes for the whole life of the window. */
export function loadTunnels(): void {
  if (loaded) return
  loaded = true
  window.workbench.on('tunnel:update', (s) => set({ states: { ...state.states, [s.id]: s } }))
  void window.workbench.invoke('tunnel:list').then(({ tunnels, states }) => set({ tunnels, states: Object.fromEntries(states.map((s) => [s.id, s])) }))
}

export async function saveTunnel(t: TunnelInput): Promise<string> {
  const r = await window.workbench.invoke('tunnel:save', t)
  set({ tunnels: r.tunnels })
  return r.id
}

export async function deleteTunnel(id: string): Promise<void> {
  set({ tunnels: await window.workbench.invoke('tunnel:delete', id) })
}

export const startTunnel = (id: string): Promise<void> => window.workbench.invoke('tunnel:start', id)
export const stopTunnel = (id: string): Promise<void> => window.workbench.invoke('tunnel:stop', id)

export const isActive = (s: TunnelState | undefined): boolean => !!s && (s.state === 'starting' || s.state === 'running' || s.state === 'retrying')
