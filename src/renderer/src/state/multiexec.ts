// MultiExec (MobaXterm): what is typed in one terminal goes to every terminal taking part.
import { useSyncExternalStore } from 'react'
import type { SessionId } from '@shared/ipc'
import { routeInput } from '@shared/macros'
import { terminalTargets } from './macros'

interface MultiExecState {
  on: boolean
  /** Terminals left out (they still show, but only get what is typed in them). */
  excluded: ReadonlySet<SessionId>
}

let state: MultiExecState = { on: false, excluded: new Set() }
const listeners = new Set<() => void>()
const set = (patch: Partial<MultiExecState>): void => {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

export function useMultiExec(): MultiExecState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => state
  )
}

export const isMultiExecOn = (): boolean => state.on

export function setMultiExec(on: boolean): void {
  // every terminal takes part again each time MultiExec starts
  if (on !== state.on) set({ on, excluded: new Set() })
}

export function setIncluded(sessionId: SessionId, included: boolean): void {
  const excluded = new Set(state.excluded)
  if (included) excluded.delete(sessionId)
  else excluded.add(sessionId)
  set({ excluded })
}

/** Sends input typed (or played) in a terminal: to that terminal only, or to all of them in MultiExec. */
export function sendInput(source: SessionId, data: string, sourceAppCursor: boolean): void {
  const targets = terminalTargets().map((t) => ({ ...t, included: !state.excluded.has(t.id) }))
  for (const r of routeInput(source, data, sourceAppCursor, targets, state.on)) window.workbench.send('term:write', r.id, r.data)
}
