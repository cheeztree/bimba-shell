// "Riprendi la sessione precedente": the tabs open when the app was closed, saved to
// last-session.json. Never any secret: passwords/passphrases are stripped here, so a quick
// connection asks for its password again; saved sessions take theirs from the vault.
import type { AuthConfig, ConnectOptions, ViewMode } from './ipc'
import { isValidTmuxName } from './tmux'

/** Where each part of a tab was: terminal folder (as the shell reported it), file panels. */
export interface Places {
  /** Terminal folder, known only when the shell reports it (OSC 7). */
  term?: string
  /** The "aggancio cartella" hook had been typed into the shell: type it again. */
  hook?: boolean
  /** SFTP panel next to the terminal. */
  dock?: string
  /** File manager panels. */
  local?: string
  remote?: string
}

export type RestoreTab =
  | { kind: 'saved'; savedId: string; viewMode: ViewMode; places?: Places; tmux?: string }
  | { kind: 'quick'; title: string; opts: ConnectOptions; viewMode: ViewMode; places?: Places }

export interface RestoreState {
  tabs: RestoreTab[]
  /** Index of the tab that was in front. */
  active: number
}

export const EMPTY_RESTORE: RestoreState = { tabs: [], active: 0 }
const MAX_TABS = 50

const str = (v: unknown, max = 1024): v is string => typeof v === 'string' && v.length > 0 && v.length <= max

function cleanAuth(a: unknown): AuthConfig | null {
  if (!a || typeof a !== 'object') return null
  const x = a as Record<string, unknown>
  switch (x.type) {
    case 'password':
      return { type: 'password' }
    case 'key':
      return str(x.privateKeyPath, 4096) ? { type: 'key', privateKeyPath: x.privateKeyPath } : null
    case 'agent':
      return x.agent === 'openssh' || x.agent === 'pageant' || x.agent === 'auto' ? { type: 'agent', agent: x.agent } : { type: 'agent' }
    case 'keyboard-interactive':
      return { type: 'keyboard-interactive' }
    default:
      return null
  }
}

/** Connection options with every secret removed (and nothing unexpected kept). */
export function stripSecrets(o: ConnectOptions): ConnectOptions | null {
  if (!o || typeof o !== 'object') return null
  const port = Number(o.port)
  const auth = cleanAuth(o.auth)
  if (!str(o.host, 255) || !str(o.username, 255) || !Number.isInteger(port) || port < 1 || port > 65535 || !auth) return null
  const out: ConnectOptions = { host: o.host, port, username: o.username, auth }
  if (typeof o.keepaliveInterval === 'number' && o.keepaliveInterval >= 0) out.keepaliveInterval = o.keepaliveInterval
  if (str(o.x11, 255)) out.x11 = o.x11
  if (isValidTmuxName(o.tmux)) out.tmux = o.tmux
  return out
}

export function cleanPlaces(p: unknown): Places | undefined {
  if (!p || typeof p !== 'object') return undefined
  const x = p as Record<string, unknown>
  const out: Places = {}
  for (const k of ['term', 'dock', 'local', 'remote'] as const) if (str(x[k], 4096)) out[k] = x[k] as string
  if (x.hook === true) out.hook = true
  return Object.keys(out).length ? out : undefined
}

/** Validates what comes from disk or from the renderer. */
export function sanitizeRestore(raw: unknown): RestoreState {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as RestoreState).tabs)) return EMPTY_RESTORE
  const tabs: RestoreTab[] = []
  for (const t of (raw as RestoreState).tabs.slice(0, MAX_TABS)) {
    if (!t || typeof t !== 'object') continue
    const viewMode: ViewMode = t.viewMode === 'files' ? 'files' : 'terminal'
    const places = cleanPlaces(t.places)
    const extra = places ? { places } : {}
    if (t.kind === 'saved' && str(t.savedId, 200))
      tabs.push({ kind: 'saved', savedId: t.savedId, viewMode, ...extra, ...(isValidTmuxName(t.tmux) ? { tmux: t.tmux } : {}) })
    else if (t.kind === 'quick') {
      const opts = stripSecrets(t.opts)
      if (opts) tabs.push({ kind: 'quick', title: str(t.title, 300) ? t.title : `${opts.username}@${opts.host}`, opts, viewMode, ...extra })
    }
  }
  const a = Number((raw as RestoreState).active)
  return { tabs, active: Number.isInteger(a) && a >= 0 && a < tabs.length ? a : 0 }
}
