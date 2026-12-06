// Drag a panel by its title to another place: shared by the SFTP panel, the sidebar and the transfer queue.
// The pointer must move a few pixels before it counts as a drag (a click stays a click); Esc cancels.

/** Elements inside a title bar that keep their own click and never start a drag. */
const INTERACTIVE = 'button, input, select, textarea, label, a, [role="tab"]'

export interface EdgeDragOptions<Z extends string> {
  /** Zone under the pointer, or null. */
  zoneAt: (x: number, y: number) => Z | null
  /** Called while dragging with the zone under the pointer; undefined when the drag ends. */
  onOver: (zone: Z | null | undefined) => void
  onDrop: (zone: Z) => void
}

/** Starts a drag from a pointerdown on a title bar. Returns false (and does nothing) on a control. */
export function startEdgeDrag<Z extends string>(e: React.PointerEvent, opts: EdgeDragOptions<Z>): boolean {
  const t = e.target as HTMLElement
  if (e.button !== 0 || t.closest(INTERACTIVE)) return false
  e.preventDefault() // no text selection while dragging
  window.getSelection()?.removeAllRanges()
  const x0 = e.clientX
  const y0 = e.clientY
  let dragging = false
  let over: Z | null = null
  const move = (ev: PointerEvent): void => {
    if (!dragging && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return
    if (!dragging) document.body.classList.add('dock-dragging')
    dragging = true
    over = opts.zoneAt(ev.clientX, ev.clientY)
    opts.onOver(over)
  }
  const end = (drop: boolean): void => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('keydown', key, true)
    document.body.classList.remove('dock-dragging')
    opts.onOver(undefined)
    if (drop && dragging && over) opts.onDrop(over)
  }
  const up = (): void => end(true)
  const key = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      end(false)
    }
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('keydown', key, true)
  return true
}

/** Drop targets drawn while dragging; `className` positions the overlay (see styles.css). */
export function DockOverlay<Z extends string>({
  zones,
  over,
  labels,
  className = ''
}: {
  zones: readonly Z[]
  over: Z | null
  labels: Record<Z, string>
  className?: string
}): React.JSX.Element {
  return (
    <div className={`dock-drop ${className}`} aria-hidden>
      {zones.map((z) => (
        <div key={z} className={`dock-zone zone-${z} ${over === z ? 'over' : ''}`}>
          {labels[z]}
        </div>
      ))}
    </div>
  )
}

/** Small handle shown in title bars that are otherwise all buttons. */
export function DragGrip({ title }: { title: string }): React.JSX.Element {
  return (
    <span className="drag-grip" title={title} aria-hidden>
      ⠿
    </span>
  )
}
