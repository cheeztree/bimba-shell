import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import type { SessionId } from '@shared/ipc'
import { shortcutOf } from '@shared/macros'
import { macroForShortcut, playMacro, recordInput, registerTerminal } from '../state/macros'
import { isMultiExecOn, sendInput } from '../state/multiexec'
import { EchoPredictor } from '@shared/predictEcho'
import { echoMedian, forgetEcho, keySent, outputArrived } from '../state/echo'
import { getSettings, useSettings } from '../state/settings'
import { normalizeTheme, TERMINAL_THEME } from '@shared/theme'

interface Props {
  sessionId: SessionId
  active: boolean
  closed: boolean
  /** Current folder reported by the shell via OSC 7. */
  onCwd?: (path: string) => void
  /** Typed into the shell once it is open (previous session: back to the same folder). */
  startInput?: string
}

/**
 * Draws the terminal with WebGL (GPU): the default DOM renderer rebuilds HTML rows at every update and
 * makes fast output and typing feel laggy. If WebGL isn't available or the GPU context is lost, xterm
 * falls back to the DOM renderer by itself once the addon is disposed.
 */
function enableGpuRenderer(term: Terminal): void {
  try {
    const gl = new WebglAddon()
    gl.onContextLoss(() => gl.dispose())
    term.loadAddon(gl)
  } catch (e) {
    console.warn('WebGL renderer not available, using the DOM renderer:', e)
  }
}

export function TerminalView({ sessionId, active, closed, onCwd, startInput }: Props): React.JSX.Element {
  const startInputRef = useRef(startInput)
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const onCwdRef = useRef(onCwd)
  onCwdRef.current = onCwd
  const theme = normalizeTheme(useSettings().layout.theme)
  const themeRef = useRef(theme)
  themeRef.current = theme
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = TERMINAL_THEME[theme]
  }, [theme])

  useEffect(() => {
    const term = new Terminal({
      fontFamily: 'Cascadia Mono, Consolas, monospace',
      fontSize: 14,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      theme: TERMINAL_THEME[themeRef.current]
    })
    const fit = new FitAddon()
    const search = new SearchAddon()
    term.loadAddon(fit)
    term.loadAddon(search)
    // xterm measures the font when it opens: in a hidden tab (previous session, background) it would
    // measure nothing and space letters wrongly, so it opens the first time the tab is visible.
    let opened = false
    const openIfVisible = (): void => {
      if (!hostRef.current?.offsetParent) return
      if (!opened) {
        term.open(hostRef.current)
        opened = true
        enableGpuRenderer(term)
      }
      fit.fit()
    }
    openIfVisible()
    termRef.current = term

    // OSC 7: "file://host/path" sent by the shell at each prompt.
    const osc7 = term.parser.registerOscHandler(7, (data) => {
      const m = /^file:\/\/[^/]*(\/.*)$/.exec(data)
      if (m) {
        let p = m[1]
        try {
          p = decodeURIComponent(p)
        } catch {
          /* raw path with a literal % */
        }
        onCwdRef.current?.(p)
      }
      return true
    })
    fitRef.current = fit
    searchRef.current = search

    // Server output still being parsed by xterm: until it is drawn, the cursor position is not final.
    let inFlight = 0
    const writeServer = (d: string): void => {
      inFlight++
      term.write(d, () => void inFlight--)
    }
    // Far-away servers: typed keys show up at once instead of after the round trip (see predictEcho.ts)
    const predictor = new EchoPredictor(
      {
        startColumn: () => {
          const b = term.buffer.active
          if (inFlight > 0 || b.type !== 'normal') return null
          const line = b.getLine(b.baseY + b.cursorY)
          // only typing at the end of the line: nothing on the right of the cursor
          return line && line.translateToString(true).length <= b.cursorX ? b.cursorX : null
        },
        cols: () => term.cols,
        draw: (d) => term.write(d)
      },
      {
        enabled: () => {
          const mode = getSettings().terminal.predictiveEcho
          if (mode === 'off' || isMultiExecOn()) return false
          return mode === 'on' || (echoMedian(sessionId) ?? 0) >= 30
        }
      }
    )

    // Subscribe BEFORE opening the shell so the first bytes (banner, prompt) are not lost.
    const offData = window.workbench.on('term:data', (p) => {
      if (p.sessionId !== sessionId) return
      outputArrived(sessionId)
      const rest = predictor.output(p.data)
      if (rest) writeServer(rest)
    })
    const offExit = window.workbench.on('term:exit', (p) => {
      if (p.sessionId === sessionId) predictor.reset()
      if (p.sessionId === sessionId) term.write(`\r\n\x1b[90m[sessione terminata${p.code != null ? `, codice ${p.code}` : ''}]\x1b[0m\r\n`)
    })

    // Clipboard goes through the main process (navigator.clipboard can fail silently in the sandbox).
    const copy = (text: string): void => void window.workbench.invoke('clip:writeText', text).catch(() => undefined)
    const pasteClipboard = (): void =>
      void window.workbench.invoke('clip:readText').then(
        (t) => t && term.paste(t),
        () => undefined
      )

    // Selecting text copies it, like MobaXterm/PuTTY (after the mouse is released, not at every move).
    let selTimer: ReturnType<typeof setTimeout> | undefined
    const selSub = term.onSelectionChange(() => {
      clearTimeout(selTimer)
      selTimer = setTimeout(() => {
        const sel = term.getSelection()
        if (sel) copy(sel)
      }, 150)
    })

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      // macro shortcuts (checked first: the user chose them on purpose)
      const combo = shortcutOf(e)
      const macro = combo ? macroForShortcut(combo) : undefined
      if (macro) {
        e.preventDefault()
        void playMacro(macro, sessionId).catch(() => undefined)
        return false
      }
      const k = e.key.toLowerCase()
      if (e.ctrlKey && e.shiftKey) {
        if (k === 'c') {
          const sel = term.getSelection()
          if (sel) copy(sel)
          return false
        }
        if (k === 'v') {
          pasteClipboard()
          return false
        }
        if (k === 'f') {
          setSearchOpen(true)
          return false
        }
        // Let the app handle Ctrl+Shift+T / W (new / close tab) and M (MultiExec).
        if (k === 't' || k === 'w' || k === 'm') return false
      }
      // Ctrl+Tab switches tabs.
      if (e.ctrlKey && e.key === 'Tab') return false
      return true
    })

    // Right click (and middle click) paste, like PuTTY/MobaXterm. With text selected, that text is
    // pasted directly (it's also on the clipboard already), so "select a command, right click" runs it again.
    const pasteHere = (): void => {
      const sel = term.getSelection()
      term.focus()
      if (sel) {
        copy(sel)
        term.clearSelection()
        term.paste(sel)
      } else pasteClipboard()
    }
    const onContext = (e: MouseEvent): void => {
      e.preventDefault()
      pasteHere()
    }
    const onAux = (e: MouseEvent): void => {
      if (e.button !== 1) return
      e.preventDefault()
      pasteHere()
    }
    // Chromium would start auto-scroll on a middle press.
    const onMiddleDown = (e: MouseEvent): void => {
      if (e.button === 1) e.preventDefault()
    }
    hostRef.current!.addEventListener('contextmenu', onContext)
    hostRef.current!.addEventListener('auxclick', onAux)
    hostRef.current!.addEventListener('mousedown', onMiddleDown)

    const dataSub = term.onData((d) => {
      // a single typed character (not a paste) waits for its echo: see the monitor bar
      if (d.length === 1 && d >= ' ') keySent(sessionId)
      sendInput(sessionId, d, term.modes.applicationCursorKeysMode)
      recordInput(sessionId, d)
      predictor.typed(d)
    })
    const unregister = registerTerminal(sessionId, {
      appCursor: () => term.modes.applicationCursorKeysMode,
      focus: () => term.focus()
    })
    const resizeSub = term.onResize(({ cols, rows }) => window.workbench.send('term:resize', sessionId, cols, rows))

    void window.workbench.invoke('term:open', sessionId, term.cols, term.rows).then(() => {
      if (startInputRef.current) window.workbench.send('term:write', sessionId, startInputRef.current)
      startInputRef.current = undefined
    }, (e: Error) => {
      term.write(`\r\n\x1b[31mImpossibile aprire la shell: ${e.message}\x1b[0m\r\n`)
    })

    const ro = new ResizeObserver(openIfVisible)
    ro.observe(hostRef.current!)
    const host = hostRef.current!

    return () => {
      ro.disconnect()
      osc7.dispose()
      host.removeEventListener('contextmenu', onContext)
      host.removeEventListener('auxclick', onAux)
      host.removeEventListener('mousedown', onMiddleDown)
      clearTimeout(selTimer)
      selSub.dispose()
      offData()
      offExit()
      dataSub.dispose()
      unregister()
      resizeSub.dispose()
      predictor.reset()
      term.dispose()
      forgetEcho(sessionId)
    }
  }, [sessionId])

  useEffect(() => {
    if (active) {
      requestAnimationFrame(() => {
        fitRef.current?.fit()
        termRef.current?.focus()
      })
    }
  }, [active])

  useEffect(() => {
    if (closed) termRef.current?.write('\r\n\x1b[33m[connessione chiusa]\x1b[0m\r\n')
  }, [closed])

  const find = (dir: 'next' | 'prev'): void => {
    if (!query) return
    const opts = { caseSensitive: false, decorations: { activeMatchColorOverviewRuler: '#ffaa00', matchOverviewRuler: '#888' } }
    if (dir === 'next') searchRef.current?.findNext(query, opts)
    else searchRef.current?.findPrevious(query, opts)
  }

  return (
    <div className="terminal-wrap">
      {searchOpen && (
        <div className="term-search">
          <input
            autoFocus
            value={query}
            placeholder="Cerca nel terminale"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') find(e.shiftKey ? 'prev' : 'next')
              if (e.key === 'Escape') {
                setSearchOpen(false)
                searchRef.current?.clearDecorations()
                termRef.current?.focus()
              }
            }}
          />
          <button onClick={() => find('prev')}>↑</button>
          <button onClick={() => find('next')}>↓</button>
          <button
            onClick={() => {
              setSearchOpen(false)
              searchRef.current?.clearDecorations()
              termRef.current?.focus()
            }}
          >
            ×
          </button>
        </div>
      )}
      <div ref={hostRef} className="terminal-host" />
    </div>
  )
}
