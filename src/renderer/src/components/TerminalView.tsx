import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import type { SessionId } from '@shared/ipc'

interface Props {
  sessionId: SessionId
  active: boolean
  closed: boolean
  /** Current folder reported by the shell via OSC 7. */
  onCwd?: (path: string) => void
}

export function TerminalView({ sessionId, active, closed, onCwd }: Props): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const onCwdRef = useRef(onCwd)
  onCwdRef.current = onCwd

  useEffect(() => {
    const term = new Terminal({
      fontFamily: 'Cascadia Mono, Consolas, monospace',
      fontSize: 14,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      theme: { background: '#1e1e1e' }
    })
    const fit = new FitAddon()
    const search = new SearchAddon()
    term.loadAddon(fit)
    term.loadAddon(search)
    term.open(hostRef.current!)
    fit.fit()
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

    // Subscribe BEFORE opening the shell so the first bytes (banner, prompt) are not lost.
    const offData = window.workbench.on('term:data', (p) => {
      if (p.sessionId === sessionId) term.write(p.data)
    })
    const offExit = window.workbench.on('term:exit', (p) => {
      if (p.sessionId === sessionId) term.write(`\r\n\x1b[90m[sessione terminata${p.code != null ? `, codice ${p.code}` : ''}]\x1b[0m\r\n`)
    })

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      const k = e.key.toLowerCase()
      if (e.ctrlKey && e.shiftKey) {
        if (k === 'c') {
          const sel = term.getSelection()
          if (sel) void navigator.clipboard.writeText(sel)
          return false
        }
        if (k === 'v') {
          void navigator.clipboard.readText().then((t) => term.paste(t))
          return false
        }
        if (k === 'f') {
          setSearchOpen(true)
          return false
        }
        // Let the app handle Ctrl+Shift+T / Ctrl+Shift+W (new / close tab).
        if (k === 't' || k === 'w') return false
      }
      // Ctrl+Tab switches tabs.
      if (e.ctrlKey && e.key === 'Tab') return false
      return true
    })

    // Right click pastes, like PuTTY/MobaXterm.
    const onContext = (e: MouseEvent): void => {
      e.preventDefault()
      const sel = term.getSelection()
      if (sel) {
        void navigator.clipboard.writeText(sel)
        term.clearSelection()
      } else void navigator.clipboard.readText().then((t) => term.paste(t))
    }
    hostRef.current!.addEventListener('contextmenu', onContext)

    const dataSub = term.onData((d) => window.workbench.send('term:write', sessionId, d))
    const resizeSub = term.onResize(({ cols, rows }) => window.workbench.send('term:resize', sessionId, cols, rows))

    void window.workbench.invoke('term:open', sessionId, term.cols, term.rows).catch((e: Error) => {
      term.write(`\r\n\x1b[31mImpossibile aprire la shell: ${e.message}\x1b[0m\r\n`)
    })

    const ro = new ResizeObserver(() => {
      if (hostRef.current?.offsetParent) fit.fit()
    })
    ro.observe(hostRef.current!)
    const host = hostRef.current!

    return () => {
      ro.disconnect()
      osc7.dispose()
      host.removeEventListener('contextmenu', onContext)
      offData()
      offExit()
      dataSub.dispose()
      resizeSub.dispose()
      term.dispose()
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
