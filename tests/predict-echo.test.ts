// Predictive local echo: typed keys show up at once, the server's echo of them is swallowed, anything
// unexpected is taken back so the screen always ends up as the server draws it.
import { describe, expect, it } from 'vitest'
import { EchoPredictor } from '../src/shared/predictEcho'

function setup(opts: { col?: number | null; cols?: number; enabled?: boolean } = {}) {
  const drawn: string[] = []
  let timer: (() => void) | null = null
  let clock = 0
  const state = { col: opts.col === undefined ? 2 : opts.col, enabled: opts.enabled ?? true }
  const p = new EchoPredictor(
    { startColumn: () => state.col, cols: () => opts.cols ?? 80, draw: (d) => drawn.push(d) },
    {
      enabled: () => state.enabled,
      now: () => clock,
      setTimer: (fn) => (timer = fn),
      clearTimer: () => (timer = null)
    }
  )
  // what the user ends up seeing: local drawings plus server output, in order
  const screen = (server: string): string => {
    const rest = p.output(server)
    if (rest) drawn.push(rest)
    return rest
  }
  return { p, drawn, screen, state, fire: () => timer?.(), advance: (ms: number) => (clock += ms) }
}

/** Types a key: the server gets it either way; the predictor may draw it. */
const type = (p: EchoPredictor, keys: string): void => [...keys].forEach((k) => p.typed(k))

describe('EchoPredictor', () => {
  it('after the first echoed key, the next keys are drawn at once and their echo is swallowed', () => {
    const { p, drawn, screen } = setup()
    type(p, 'l')
    expect(drawn).toEqual([]) // first key of the line: not predicted
    expect(screen('l')).toBe('l') // echoed by the server: echo is on
    type(p, 's -la')
    expect(drawn.join('')).toBe('ls -la') // drawn locally, no round trip
    expect(screen('s -')).toBe('') // echo of predicted keys: nothing more to draw
    expect(screen('la')).toBe('')
    expect(p.predicted).toBe('')
  })

  it('never shows a password: no echo, no prediction', () => {
    const { p, drawn, screen } = setup()
    expect(screen('Password: ')).toBe('Password: ')
    type(p, 'segreto')
    expect(drawn).toEqual(['Password: '])
    p.typed('\r')
    expect(screen('\r\n$ ')).toBe('\r\n$ ')
    expect(drawn.join('')).not.toContain('segreto')
  })

  it('a new line needs a new echo before predicting (the command may ask for a password)', () => {
    const { p, drawn, screen } = setup()
    type(p, 'c')
    screen('c')
    type(p, 'd')
    screen('d')
    p.typed('\r')
    screen('\r\n$ ')
    type(p, 'x')
    expect(drawn.join('')).toBe('cd\r\n$ ') // "x" waits for its echo
  })

  it('takes predictions back when the server answers something else (tab completion)', () => {
    const { p, drawn, screen } = setup()
    type(p, 'c')
    screen('c')
    type(p, 'at f')
    expect(screen('at ')).toBe('') // confirmed so far
    // the server redraws instead of echoing "f" (e.g. zsh highlighting)
    expect(screen('\x1b[32mf\x1b[0m')).toBe('\x1b[1D\x1b[K\x1b[32mf\x1b[0m')
    expect(p.predicted).toBe('')
    expect(drawn.join('')).toContain('\x1b[1D\x1b[K')
  })

  it('erases a prediction the server never confirms', () => {
    const { p, drawn, screen, fire } = setup()
    type(p, 'a')
    screen('a')
    type(p, 'bc')
    fire()
    expect(drawn.at(-1)).toBe('\x1b[2D\x1b[K')
    expect(p.predicted).toBe('')
  })

  it('pauses after repeated wrong predictions, resumes later', () => {
    const { p, drawn, screen, advance } = setup()
    for (let i = 0; i < 3; i++) {
      type(p, 'a')
      screen('a') // echo on
      type(p, 'b')
      screen('X') // wrong
    }
    const before = drawn.length
    type(p, 'a')
    screen('a')
    type(p, 'b')
    expect(drawn.length).toBe(before + 1) // only the server's "a": "b" was not predicted
    screen('b')
    advance(6 * 60_000)
    type(p, 'c')
    screen('c')
    type(p, 'd')
    expect(p.predicted).toBe('d')
  })

  it('never predicts in full-screen programs, mid-line, near the right edge or when disabled', () => {
    const off = setup({ col: null }) // startColumn null: alternate screen, cursor not at end of line, output in flight
    type(off.p, 'a')
    off.screen('a')
    type(off.p, 'b')
    expect(off.p.predicted).toBe('')

    const edge = setup({ col: 76, cols: 80 })
    type(edge.p, 'a')
    edge.screen('a')
    type(edge.p, 'bcd')
    expect(edge.p.predicted).toBe('bc') // the cursor never reaches the last column (no line wrap)

    const disabled = setup({ enabled: false })
    type(disabled.p, 'a')
    disabled.screen('a')
    type(disabled.p, 'b')
    expect(disabled.p.predicted).toBe('')
  })

  it('pastes and control keys are never predicted', () => {
    const { p, screen } = setup()
    type(p, 'a')
    screen('a')
    p.typed('incollato')
    p.typed('\x7f')
    p.typed('\x1b[D')
    expect(p.predicted).toBe('')
  })
})
