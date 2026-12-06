// Startup question when tabs were open at the last close.
interface Props {
  titles: string[]
  onResume: () => void
  onDiscard: () => void
}

export function RestoreDialog({ titles, onResume, onDiscard }: Props): React.JSX.Element {
  const shown = titles.slice(0, 8)
  return (
    <div className="modal-backdrop" onKeyDown={(e) => e.key === 'Escape' && onDiscard()}>
      <div className="modal restore-dialog" role="dialog" aria-label="Riprendere la sessione precedente?">
        <h2>Riprendere la sessione precedente?</h2>
        <p>
          Alla chiusura {titles.length === 1 ? 'era aperta questa connessione' : `erano aperte ${titles.length} connessioni`}. Riprendendo si
          riconnettono nelle stesse schede; le password non salvate verranno chieste di nuovo.
        </p>
        <ul className="restore-list">
          {shown.map((t, i) => (
            <li key={i}>{t}</li>
          ))}
          {titles.length > shown.length && <li className="dim">…e altre {titles.length - shown.length}</li>}
        </ul>
        <div className="actions">
          <button onClick={onDiscard}>No, inizia da zero</button>
          <button className="primary" autoFocus onClick={onResume}>
            Riprendi
          </button>
        </div>
      </div>
    </div>
  )
}
