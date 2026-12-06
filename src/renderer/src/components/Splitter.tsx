import { useRef } from 'react'

interface Props {
  /** 'col' = vertical bar between columns (drag horizontally); 'row' = horizontal bar between rows. */
  direction: 'col' | 'row'
  /** Receives the pointer position (clientX or clientY) while dragging. */
  onDrag: (pos: number) => void
  onDoubleClick?: () => void
}

export function Splitter({ direction, onDrag, onDoubleClick }: Props): React.JSX.Element {
  const dragging = useRef(false)
  return (
    <div
      className={`splitter ${direction}`}
      role="separator"
      aria-orientation={direction === 'col' ? 'vertical' : 'horizontal'}
      onDoubleClick={onDoubleClick}
      onPointerDown={(e) => {
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
        document.body.classList.add(direction === 'col' ? 'resizing-col' : 'resizing-row')
      }}
      onPointerMove={(e) => {
        if (dragging.current) onDrag(direction === 'col' ? e.clientX : e.clientY)
      }}
      onPointerUp={(e) => {
        dragging.current = false
        e.currentTarget.releasePointerCapture(e.pointerId)
        document.body.classList.remove('resizing-col', 'resizing-row')
      }}
    />
  )
}
