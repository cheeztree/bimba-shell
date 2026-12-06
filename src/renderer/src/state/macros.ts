// Macros: list (mirrors macros.json), recording from a terminal, playback into a terminal.
import { useSyncExternalStore } from 'react'
import type { SessionId } from '@shared/ipc'
import { parseMacro, recordingToText, type Macro, type MacroInput } from '@shared/macros'
import { sendInput } from './multiexec'

export interface Recording {
  sessionId: SessionId
  startedAt: number
  chunks: { at: number; data: string }[]
}

interface Playing {
  macroId: string
  sessionId: SessionId
  cancel: () => void
}

interface MacroState {
  macros: Macro[]
  recording: Recording | null
  playing: Playing | null
  /** Session of the active tab (target of ▶ in the macro panel). */
  activeSession: SessionId | null
}

let state: MacroState = { macros: [], recording: null, playing: null, activeSession: null }
const listeners = new Set<() => void>()
const set = (patch: Partial<MacroState>): void => {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

export function useMacros(): MacroState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => state
  )
}
export const getMacros = (): MacroState => state

let loaded = false
export function loadMacros(): void {
  if (loaded) return
  loaded = true
  void window.workbench.invoke('macro:list').then((macros) => set({ macros }))
}

export async function saveMacro(m: MacroInput): Promise<string> {
  const r = await window.workbench.invoke('macro:save', m)
  set({ macros: r.macros })
  return r.id
}
export async function deleteMacro(id: string): Promise<void> {
  set({ macros: await window.workbench.invoke('macro:delete', id) })
}
export async function moveMacro(id: string, delta: number): Promise<void> {
  set({ macros: await window.workbench.invoke('macro:move', id, delta) })
}

export function setActiveSession(sessionId: SessionId | null): void {
  if (state.activeSession !== sessionId) set({ activeSession: sessionId })
}

// --- terminals register themselves so playback knows their mode and can give them the focus

interface TerminalHandle {
  appCursor: () => boolean
  focus: () => void
}
const terminals = new Map<SessionId, TerminalHandle>()
export function registerTerminal(sessionId: SessionId, h: TerminalHandle): () => void {
  terminals.set(sessionId, h)
  return () => {
    if (terminals.get(sessionId) === h) terminals.delete(sessionId)
    if (state.recording?.sessionId === sessionId) set({ recording: null })
    if (state.playing?.sessionId === sessionId) state.playing.cancel()
  }
}
/** Open terminals and their cursor mode (MultiExec sends to all of them). */
export const terminalTargets = (): { id: SessionId; appCursor: boolean }[] => [...terminals].map(([id, h]) => ({ id, appCursor: h.appCursor() }))
export const hasTerminal = (sessionId: SessionId | null): boolean => !!sessionId && terminals.has(sessionId)
export const focusTerminal = (sessionId: SessionId): void => terminals.get(sessionId)?.focus()

// --- recording

export function startRecording(sessionId: SessionId): void {
  set({ recording: { sessionId, startedAt: Date.now(), chunks: [] } })
  focusTerminal(sessionId)
}

/** Called by TerminalView for every piece of input the user types. */
export function recordInput(sessionId: SessionId, data: string): void {
  const r = state.recording
  if (!r || r.sessionId !== sessionId || state.playing) return
  r.chunks.push({ at: Date.now() - r.startedAt, data })
  if (r.chunks.length === 1) set({ recording: { ...r } }) // the REC badge shows "nothing yet" until the first key
}

/** Stops recording; returns the keys typed, in macro notation ('' if nothing was typed). */
export function stopRecording(): string {
  const r = state.recording
  set({ recording: null })
  return r ? recordingToText(r.chunks) : ''
}

// --- playback

const sleep = (ms: number, signal: { cancelled: boolean }): Promise<void> =>
  new Promise((res) => {
    const t0 = Date.now()
    const tick = (): void => {
      if (signal.cancelled || Date.now() - t0 >= ms) res()
      else setTimeout(tick, Math.min(100, ms - (Date.now() - t0)))
    }
    tick()
  })

/** Types the macro into a terminal. Throws if that terminal isn't open. */
export async function playMacro(macro: Macro, sessionId: SessionId): Promise<void> {
  const term = terminals.get(sessionId)
  if (!term) throw new Error('Nessun terminale aperto in cui eseguire la macro')
  state.playing?.cancel()
  const signal = { cancelled: false }
  const playing: Playing = { macroId: macro.id, sessionId, cancel: () => (signal.cancelled = true) }
  set({ playing })
  term.focus()
  try {
    for (const step of parseMacro(macro.text)) {
      if (step.delay) await sleep(step.delay, signal)
      if (signal.cancelled) break
      // in MultiExec the macro runs in every terminal taking part
      if (step.data) sendInput(sessionId, step.data, false)
    }
  } finally {
    if (state.playing === playing) set({ playing: null })
  }
}

export function stopPlaying(): void {
  state.playing?.cancel()
}

/** Macro bound to a shortcut, if any. */
export const macroForShortcut = (shortcut: string): Macro | undefined => state.macros.find((m) => m.shortcut === shortcut)
