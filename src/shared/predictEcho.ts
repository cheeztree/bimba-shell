// Predictive local echo (the idea behind Mosh): on a far-away server every key needs a full round trip
// before it shows up. While typing at the end of a shell prompt, the predictor draws the character at once
// and then swallows the server's echo of it. If the server answers anything else (tab completion, a
// prompt that changed, syntax highlighting...), the predicted characters are erased and the server's
// output is drawn as usual, so the screen always ends up exactly as the server wants it.
//
// Safety rules:
//  - only printable ASCII typed one key at a time, never pastes, never in full-screen programs (vim, less,
//    top use the alternate screen), only with the cursor at the end of the line and far from the edge;
//  - on each new line nothing is predicted until the server has echoed a key itself: a password prompt
//    (no echo) is never shown, not even for a moment;
//  - a prediction the server doesn't confirm within `timeoutMs` is erased; after a few wrong predictions
//    in a row, prediction pauses for a while (shells that redraw the whole line at every key).

export interface PredictTarget {
  /**
   * Where a first prediction could start: the cursor column if the terminal is in the normal screen with
   * the cursor at the end of the line's text and no server output still being drawn; null otherwise.
   */
  startColumn(): number | null
  /** Terminal width in columns. */
  cols(): number
  /** Draws on the terminal (local only, nothing is sent to the server). */
  draw(data: string): void
}

export interface PredictOptions {
  /** Checked at every key: predicting allowed right now (setting, measured latency, MultiExec...). */
  enabled(): boolean
  timeoutMs?: number
  now?(): number
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(t: unknown): void
}

const MAX_PENDING = 64
const MISSES_TO_PAUSE = 3
const PAUSE_MS = 5 * 60_000

export class EchoPredictor {
  /** Characters drawn locally and not yet echoed by the server. */
  private pending = ''
  /** Column of the first pending character. */
  private startCol = 0
  /** The server echoed a key on the current line: echo is on (not a password prompt). */
  private echoOn = false
  /** Keys typed without a prediction, waiting to see whether the server echoes them. */
  private unconfirmed = ''
  private misses = 0
  private pausedUntil = 0
  private timer: unknown = null
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (t: unknown) => void

  constructor(
    private readonly term: PredictTarget,
    private readonly opts: PredictOptions
  ) {
    this.timeoutMs = opts.timeoutMs ?? 1500
    this.now = opts.now ?? (() => Date.now())
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  }

  /** Characters currently shown but not confirmed (for tests and diagnostics). */
  get predicted(): string {
    return this.pending
  }

  /** The user typed `data` (already sent to the server). Draws it at once when it is safe. */
  typed(data: string): void {
    const printable = data.length === 1 && data >= ' ' && data <= '~'
    if (!printable) {
      // Enter, Ctrl+C, arrows, Backspace, pastes...: what comes next is unknown until the server answers
      if (data.includes('\r') || data.includes('\n') || data.includes('\x03') || data.includes('\x15')) this.echoOn = false
      this.unconfirmed = ''
      return
    }
    if (!this.canPredict()) {
      this.unconfirmed = (this.unconfirmed + data).slice(-MAX_PENDING)
      return
    }
    if (!this.pending) {
      const col = this.term.startColumn()
      if (col === null) {
        this.unconfirmed = (this.unconfirmed + data).slice(-MAX_PENDING)
        return
      }
      this.startCol = col
    }
    if (this.startCol + this.pending.length + 2 >= this.term.cols() || this.pending.length >= MAX_PENDING) return
    this.pending += data
    this.term.draw(data)
    this.armTimer()
  }

  /** Output from the server: returns what still has to be drawn. */
  output(data: string): string {
    if (!data) return data
    if (!this.pending) {
      // a key typed without prediction coming back as is: the shell echoes, predictions may start
      if (this.unconfirmed && data.startsWith(this.unconfirmed[0])) this.echoOn = true
      this.unconfirmed = ''
      return data
    }
    let i = 0
    while (i < data.length && this.pending && data[i] === this.pending[0]) {
      i++
      this.pending = this.pending.slice(1)
      this.startCol++
    }
    if (!this.pending) {
      this.stopTimer()
      this.misses = 0
      return data.slice(i)
    }
    if (i === data.length) return '' // the echo arrives in pieces: wait for the rest
    // the server did something else: take back what is left and let the server draw
    const undo = this.undoText()
    this.reset()
    if (++this.misses >= MISSES_TO_PAUSE) this.pausedUntil = this.now() + PAUSE_MS
    return undo + data.slice(i)
  }

  /** Forget everything (terminal cleared, session closed). Draws nothing. */
  reset(): void {
    this.pending = ''
    this.unconfirmed = ''
    this.echoOn = false
    this.stopTimer()
  }

  private canPredict(): boolean {
    return this.echoOn && this.now() >= this.pausedUntil && this.opts.enabled()
  }

  /** Moves back over the pending characters and clears to the end of the line. */
  private undoText(): string {
    const n = this.pending.length
    return n ? `\x1b[${n}D\x1b[K` : ''
  }

  private armTimer(): void {
    this.stopTimer()
    this.timer = this.setTimer(() => {
      this.timer = null
      if (!this.pending) return
      // no echo at all: the program stopped echoing (password prompt after all, a hung server...)
      this.term.draw(this.undoText())
      this.reset()
      if (++this.misses >= MISSES_TO_PAUSE) this.pausedUntil = this.now() + PAUSE_MS
    }, this.timeoutMs)
  }

  private stopTimer(): void {
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
  }
}
