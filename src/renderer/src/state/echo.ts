// Keystroke echo time per terminal: from a key typed to its echo drawn on screen (the next frame after the
// server's answer). It is what "the terminal lags while typing" feels like, network round trip included,
// so the monitor bar can tell a slow network/server apart from a slow app.
import { useSyncExternalStore } from 'react'
import type { SessionId } from '@shared/ipc'

const KEEP = 20
/** Longer waits are not echoes (password prompts, programs that print nothing): not counted. */
const MAX_MS = 1500

const pending = new Map<SessionId, number>()
const samples = new Map<SessionId, number[]>()
const medians = new Map<SessionId, number | null>()
const listeners = new Set<() => void>()

/** A key typed in the terminal of `id` was sent to the server. */
export function keySent(id: SessionId): void {
  if (!pending.has(id)) pending.set(id, performance.now())
}

/** Output of `id` arrived: if a key is waiting for its echo, time it once it is on screen. */
export function outputArrived(id: SessionId): void {
  const t0 = pending.get(id)
  if (t0 === undefined) return
  pending.delete(id)
  requestAnimationFrame(() => {
    const dt = performance.now() - t0
    if (dt > MAX_MS) return
    const list = [...(samples.get(id) ?? []), dt].slice(-KEEP)
    samples.set(id, list)
    const m = list.length >= 3 ? Math.round([...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]) : null
    if (m !== medians.get(id)) {
      medians.set(id, m)
      listeners.forEach((l) => l())
    }
  })
}

/** Median echo time (ms) right now, outside React. */
export const echoMedian = (id: SessionId): number | null => medians.get(id) ?? null

export function forgetEcho(id: SessionId): void {
  pending.delete(id)
  samples.delete(id)
  medians.delete(id)
}

/** Median echo time (ms) of the last keys typed, null until a few keys were typed. */
export function useEcho(id: SessionId): number | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => medians.get(id) ?? null
  )
}
