// Terminal macros (MobaXterm style): what is typed in a terminal, stored as editable text.
//
// Text notation:
//   a line break        Enter
//   {Enter} {Tab} {Esc} {Backspace} {Del} {Ins} {Home} {End} {PgUp} {PgDn}
//   {Up} {Down} {Left} {Right} {F1}..{F12} {Ctrl+A}..{Ctrl+Z}
//   {wait 1500}         pause, in milliseconds
//   {x1b}               any byte, in hex
//   {{                  a literal "{"

export interface Macro {
  id: string
  name: string
  /** Keys in the notation above. */
  text: string
  /** e.g. "Ctrl+Alt+1"; works while a terminal has the focus. */
  shortcut?: string
}

export type MacroInput = Omit<Macro, 'id'> & { id?: string }

export interface MacroStep {
  /** ms to wait before sending `data`. */
  delay: number
  data: string
}

const KEYS: Record<string, string> = {
  enter: '\r',
  tab: '\t',
  esc: '\x1b',
  backspace: '\x7f',
  del: '\x1b[3~',
  ins: '\x1b[2~',
  home: '\x1b[H',
  end: '\x1b[F',
  pgup: '\x1b[5~',
  pgdn: '\x1b[6~',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  f1: '\x1bOP',
  f2: '\x1bOQ',
  f3: '\x1bOR',
  f4: '\x1bOS',
  f5: '\x1b[15~',
  f6: '\x1b[17~',
  f7: '\x1b[18~',
  f8: '\x1b[19~',
  f9: '\x1b[20~',
  f10: '\x1b[21~',
  f11: '\x1b[23~',
  f12: '\x1b[24~'
}
const LABEL: Record<string, string> = {
  enter: 'Enter', tab: 'Tab', esc: 'Esc', backspace: 'Backspace', del: 'Del', ins: 'Ins', home: 'Home', end: 'End',
  pgup: 'PgUp', pgdn: 'PgDn', up: 'Up', down: 'Down', right: 'Right', left: 'Left'
}

/** Sequence -> token, longest first; includes the "application mode" forms xterm sends in vim/less. */
const SEQ_TO_TOKEN: [string, string][] = (() => {
  const out: [string, string][] = []
  for (const [k, seq] of Object.entries(KEYS)) {
    if (k === 'enter' || k === 'tab' || k === 'esc' || k === 'backspace') continue
    out.push([seq, `{${LABEL[k] ?? k.toUpperCase()}}`])
  }
  for (const [c, k] of [['A', 'Up'], ['B', 'Down'], ['C', 'Right'], ['D', 'Left'], ['H', 'Home'], ['F', 'End']]) out.push([`\x1bO${c}`, `{${k}}`])
  out.push(['\x1b[1~', '{Home}'], ['\x1b[4~', '{End}'])
  return out.sort((a, b) => b[0].length - a[0].length)
})()

/** Text notation -> steps (pauses split the steps). */
export function parseMacro(text: string): MacroStep[] {
  const steps: MacroStep[] = []
  let delay = 0
  let data = ''
  const flush = (): void => {
    if (data) steps.push({ delay, data })
    else if (delay) steps.push({ delay, data: '' })
    delay = 0
    data = ''
  }
  const src = text.replace(/\r\n?/g, '\n')
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\n') {
      data += '\r'
      continue
    }
    if (ch !== '{') {
      data += ch
      continue
    }
    if (src[i + 1] === '{') {
      data += '{'
      i++
      continue
    }
    const end = src.indexOf('}', i + 1)
    const tok = end > i ? src.slice(i + 1, end).trim() : ''
    const val = end > i ? tokenValue(tok) : null
    if (val === null) {
      data += ch // not a token: literal "{"
      continue
    }
    i = end
    if (typeof val === 'number') {
      flush()
      delay = val
    } else data += val
  }
  flush()
  return steps
}

function tokenValue(tok: string): string | number | null {
  const low = tok.toLowerCase()
  const wait = /^wait\s+(\d+)$/.exec(low)
  if (wait) return Math.min(Number(wait[1]), 600_000)
  if (low in KEYS) return KEYS[low]
  const ctrl = /^ctrl\+([a-z@[\\\]^_])$/.exec(low)
  if (ctrl) return String.fromCharCode(ctrl[1].toUpperCase().charCodeAt(0) - 64)
  const hex = /^x((?:[0-9a-f]{2})+)$/.exec(low)
  if (hex) return hex[1].replace(/../g, (h) => String.fromCharCode(parseInt(h, 16)))
  return null
}

/** Data typed in the terminal -> text notation. */
export function encodeKeys(data: string): string {
  let out = ''
  for (let i = 0; i < data.length; ) {
    const hit = data[i] === '\x1b' ? SEQ_TO_TOKEN.find(([seq]) => data.startsWith(seq, i)) : undefined
    if (hit) {
      out += hit[1]
      i += hit[0].length
      continue
    }
    const ch = data[i]
    const c = ch.charCodeAt(0)
    if (ch === '\r') out += '\n'
    else if (ch === '\t') out += '{Tab}'
    else if (ch === '\x1b') out += '{Esc}'
    else if (ch === '\x7f') out += '{Backspace}'
    else if (ch === '{') out += '{{'
    else if (c >= 1 && c <= 26) out += `{Ctrl+${String.fromCharCode(c + 64)}}`
    else if (c < 32) out += `{x${c.toString(16).padStart(2, '0')}}`
    else out += ch
    i++
  }
  return out
}

/** Recording: a gap shorter than this is typing speed, not a deliberate pause. */
export const RECORD_PAUSE_MS = 1000

/** Recorded input chunks (ms since start of recording) -> text notation. */
export function recordingToText(chunks: { at: number; data: string }[]): string {
  let out = ''
  let last: number | null = null
  for (const c of chunks) {
    // bracketed paste markers are the terminal's business, not keys the user typed
    const data = c.data.replace(/\x1b\[20[01]~/g, '')
    if (!data) continue
    if (last !== null && c.at - last >= RECORD_PAUSE_MS) out += `{wait ${Math.round((c.at - last) / 100) * 100}}`
    out += encodeKeys(data)
    last = c.at
  }
  return out
}

/** In "application cursor" mode (vim, less…) arrows and Home/End are sent as ESC O x. */
export function toAppCursor(data: string): string {
  return data.replace(/\x1b\[([ABCDHF])/g, '\x1bO$1')
}

/** Back to the normal form of arrows / Home / End (input typed in a terminal in application cursor mode). */
export function fromAppCursor(data: string): string {
  return data.replace(/\x1bO([ABCDHF])/g, '\x1b[$1')
}

export interface InputTarget {
  id: string
  /** The terminal is in application cursor mode (vim, less…). */
  appCursor: boolean
  /** Takes part in MultiExec. */
  included: boolean
}

/**
 * MultiExec: where a piece of input goes. With MultiExec off, or typed in a terminal left out of it,
 * only to the source; otherwise to every terminal taking part, each with arrows in the mode it expects.
 */
export function routeInput(
  source: string,
  data: string,
  sourceAppCursor: boolean,
  targets: InputTarget[],
  multiExec: boolean
): { id: string; data: string }[] {
  const src = targets.find((t) => t.id === source)
  if (!multiExec || !src?.included) return [{ id: source, data }]
  const plain = sourceAppCursor ? fromAppCursor(data) : data
  return targets.filter((t) => t.included).map((t) => ({ id: t.id, data: t.appCursor ? toAppCursor(plain) : plain }))
}

/** "Ctrl+Alt+1" style name of a key event (null for bare keys that can't be shortcuts). */
export function shortcutOf(e: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey?: boolean; key: string; code?: string }): string | null {
  if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(e.key)) return null
  const fkey = /^F([1-9]|1[0-2])$/.test(e.key)
  if (!e.ctrlKey && !e.altKey && !fkey) return null
  // digits/letters by physical key, so Shift doesn't turn "1" into "!"
  let k = e.key.length === 1 ? e.key.toUpperCase() : e.key
  if (e.code && /^Digit\d$/.test(e.code)) k = e.code.slice(5)
  else if (e.code && /^Key[A-Z]$/.test(e.code)) k = e.code.slice(3)
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', k].filter(Boolean).join('+')
}

/** Shortcuts the terminal already uses. */
export const RESERVED_SHORTCUTS = new Set(['Ctrl+Shift+C', 'Ctrl+Shift+V', 'Ctrl+Shift+F', 'Ctrl+Shift+T', 'Ctrl+Shift+W', 'Ctrl+Shift+E', 'Ctrl+Shift+B', 'Ctrl+Tab', 'Ctrl+Shift+Tab'])
