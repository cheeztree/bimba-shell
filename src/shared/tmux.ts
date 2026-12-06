// "Mantieni la sessione sul server": the terminal runs inside tmux on the server, so closing the
// connection only detaches it. Programs keep running, and reconnecting reattaches to the same
// screen. If tmux is missing, a normal login shell opens with a notice.

const NAME = /^[A-Za-z0-9_-]{1,64}$/

export const isValidTmuxName = (n: unknown): n is string => typeof n === 'string' && NAME.test(n)

/** Stable name for a saved session; a second tab of the same session gets "-2", "-3"... */
export function tmuxNameFor(savedId: string, taken: readonly string[] = []): string {
  const base = `sshwb-${savedId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'session'}`
  if (!taken.includes(base)) return base
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`
}

export const TMUX_MISSING = 'tmux non trovato sul server: si apre una shell normale e i programmi si fermeranno alla disconnessione.'

/**
 * Command run (with a pty) instead of the login shell. Wrapped in sh so it works whatever the user's
 * shell is; the name is validated, so nothing in it needs quoting.
 */
export function tmuxCommand(name: string): string {
  if (!isValidTmuxName(name)) throw new Error(`Nome sessione tmux non valido: "${name}"`)
  return (
    `exec sh -c 'if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${name}; ` +
    `else printf "\\033[33m[tmux] %s\\033[0m\\r\\n" "${TMUX_MISSING}"; exec "\${SHELL:-/bin/sh}" -l; fi'`
  )
}
