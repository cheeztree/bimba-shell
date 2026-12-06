/** "Inoltro X11" option shared by the session editor and the quick connect dialog. */
export const X11_DEFAULT = 'localhost:0'
export const validX11Display = (d: string): boolean => /^(\[[^\]]+\]|[^:\s]*):\d+(\.\d+)?$/.test(d.trim())

export function X11Field({ display, onChange }: { display: string | null; onChange: (d: string | null) => void }): React.JSX.Element {
  return (
    <>
      <label className="check">
        <input type="checkbox" checked={display !== null} onChange={(e) => onChange(e.target.checked ? X11_DEFAULT : null)} />
        <span>Inoltro X11 (programmi grafici del server su questo PC)</span>
      </label>
      {display !== null && (
        <label className="x11-display">
          Display del server X su questo PC
          <input value={display} onChange={(e) => onChange(e.target.value)} spellCheck={false} placeholder={X11_DEFAULT} />
          <small>
            Serve un server X già avviato: VcXsrv (con «Disable access control»), Xming o X410.
            {!validX11Display(display) && <span className="error-text"> Formato: host:numero, es. localhost:0</span>}
          </small>
        </label>
      )}
    </>
  )
}
