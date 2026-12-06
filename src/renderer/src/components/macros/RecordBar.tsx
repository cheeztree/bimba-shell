import { useEffect, useState } from 'react'
import type { MacroInput } from '@shared/macros'
import { focusTerminal, getMacros, saveMacro, stopRecording, useMacros } from '../../state/macros'
import { updateLayout } from '../../state/settings'
import { MacroEditor } from './MacroPanel'

/** "● REC 0:12 · Stop" in the tab bar while a macro is being recorded; Stop opens the editor to name it. */
export function RecordBar(): React.JSX.Element | null {
  const { recording } = useMacros()
  const [now, setNow] = useState(Date.now())
  const [draft, setDraft] = useState<MacroInput | null>(null)
  const [empty, setEmpty] = useState(false)

  useEffect(() => {
    if (!recording) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [recording])

  const stop = (): void => {
    const sessionId = recording?.sessionId
    const text = stopRecording()
    if (!text) {
      setEmpty(true)
      setTimeout(() => setEmpty(false), 2500)
      if (sessionId) focusTerminal(sessionId)
      return
    }
    const used = new Set(getMacros().macros.map((m) => m.name.toLowerCase()))
    let n = getMacros().macros.length + 1
    while (used.has(`macro ${n}`)) n++
    setDraft({ name: `Macro ${n}`, text })
  }

  const secs = recording ? Math.max(0, Math.floor((now - recording.startedAt) / 1000)) : 0
  return (
    <>
      {recording && (
        <div className="rec-bar" role="status" title="Registra i tasti premuti nel terminale. Non digitare password: le macro sono salvate in chiaro.">
          <span className="rec-dot" aria-hidden />
          REC {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}
          {!recording.chunks.length && <span className="dim"> · scrivi nel terminale</span>}
          <button className="rec-stop" onClick={stop}>
            ■ Stop
          </button>
          <button
            className="link dim"
            onClick={() => {
              stopRecording()
              focusTerminal(recording.sessionId)
            }}
          >
            Annulla
          </button>
        </div>
      )}
      {empty && <span className="rec-bar dim">Nessun tasto registrato</span>}
      {draft && (
        <MacroEditor
          initial={draft}
          onCancel={() => setDraft(null)}
          onSave={async (m) => {
            await saveMacro(m)
            setDraft(null)
            updateLayout({ sidebarVisible: true, sidebarTab: 'macros' })
          }}
        />
      )}
    </>
  )
}
