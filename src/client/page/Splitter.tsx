/**
 * A drag splitter between two panes (design §4 splitters, M4 round 13): the owner positions it over the
 * hairline the two panes share and decides what the pointer's travel means — a width in px, a share of a
 * height. It is also a keyboard control (D34): a focusable separator whose arrow keys move it the same
 * way, 16 px at a time — ArrowRight / ArrowDown step in that direction, ArrowLeft / ArrowUp the other way;
 * the owner's `onStep` decides what the move means for its panes (the pane before the separator grows or shrinks).
 * While a drag lasts the whole window shows the resize cursor and selects nothing, so the pointer may
 * leave the strip without the cursor flickering.
 */
import { useRef, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'

export const SPLITTER_STEP = 16

export interface SplitterProps {
  /** `vertical`: a vertical bar between two side-by-side panes, dragged along x. `horizontal`: between stacked panes, dragged along y. */
  readonly orientation: 'vertical' | 'horizontal'
  readonly label: string
  /** The pointer's travel since the press, in px (+x for vertical, +y for horizontal); called on every move. */
  readonly onDrag: (delta: number) => void
  /** Before the first move of a drag: the owner records the size it will apply the travel to. */
  readonly onDragStart?: () => void
  /** One keyboard step in px: +1 for the "grow" direction (ArrowRight / ArrowDown), −1 the other way. */
  readonly onStep: (direction: 1 | -1) => void
  readonly style: CSSProperties
  /** The `data-*` hook the verification lists look for (its value is ''). */
  readonly testId: string
}

export function Splitter(props: SplitterProps): ReactNode {
  const { orientation, label, onDrag, onDragStart, onStep, style, testId } = props
  const drag = useRef<{ start: number; previous: number } | null>(null)
  const cursor = orientation === 'vertical' ? 'col-resize' : 'row-resize'

  const onPointerDown = (event: ReactMouseEvent): void => {
    // The main button only; a right or middle click leaves the strip alone.
    if (event.button !== 0) return
    event.preventDefault()
    const start = orientation === 'vertical' ? event.clientX : event.clientY
    drag.current = { start, previous: 0 }
    onDragStart?.()
    const previousCursor = document.body.style.cursor
    const previousSelect = document.body.style.userSelect
    document.body.style.cursor = cursor
    document.body.style.userSelect = 'none'
    const move = (e: MouseEvent): void => {
      if (drag.current === null) return
      const delta = (orientation === 'vertical' ? e.clientX : e.clientY) - drag.current.start
      if (delta === drag.current.previous) return
      drag.current.previous = delta
      onDrag(delta)
    }
    const up = (): void => {
      drag.current = null
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousSelect
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const onKeyDown = (event: ReactKeyboardEvent): void => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
    const grow = orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown'
    const shrink = orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp'
    if (event.key !== grow && event.key !== shrink) return
    event.preventDefault()
    onStep(event.key === grow ? 1 : -1)
  }

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      title={label}
      tabIndex={0}
      className="dc-splitter"
      style={{ ...style, cursor }}
      data-dc-splitter={orientation}
      {...{ [testId]: '' }}
      onMouseDown={onPointerDown}
      onKeyDown={onKeyDown}
    />
  )
}
