/** Small presentation primitives shared by the restored workbench pages. */
import { useEffect, useRef, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ConnectionColor } from '../../shared/types.ts'

export const ui = {
  scroll: { overflow: 'auto', minHeight: 0, flex: 1 } as CSSProperties,
  row: { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' } as CSSProperties,
  required: { color: 'var(--dsw-alias-state-error-primary)' } as CSSProperties,
  fieldError: { paddingLeft: 80 } as CSSProperties,
}

export function cx(...names: readonly (string | false | undefined | null)[]): string {
  return names.filter((name): name is string => typeof name === 'string' && name !== '').join(' ')
}

export function errorText(error: { readonly code?: string; readonly message?: string } | undefined | null): string {
  if (error === undefined || error === null) return ''
  return `[${error.code ?? 'error'}] ${error.message ?? ''}`.trim()
}

export function EnvTag({ environment, color, variant = 'pill' }: { readonly environment: string | undefined; readonly color: ConnectionColor; readonly variant?: 'pill' | 'bar' }): ReactNode {
  if (environment === undefined || environment === '') return null
  const base = variant === 'bar' ? 'dc-env-bar' : 'dc-env'
  return <span className={cx(base, color !== 'neutral' && `${base}-${color}`)} data-dc-env={environment} data-dc-env-color={color} title={environment}>{variant === 'pill' ? environment : ''}</span>
}

/**
 * `wide` is the shared 600 px card; `width` names an explicit card width for dialogs that show
 * wide tables (clamped to the viewport by `.dc-modal-card { max-width: 100% }`). `testId` marks
 * the overlay (`data-dc-modal`) so a test can tell nested dialogs apart.
 */
export function Modal({ title, onClose, children, wide = false, width, testId }: { readonly title: string; readonly onClose: () => void; readonly children: ReactNode; readonly wide?: boolean; readonly width?: number; readonly testId?: string }): ReactNode {
  const card = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const element = card.current
    const initial = element?.querySelector<HTMLElement>('[data-dc-modal-autofocus]')
      ?? element?.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), [tabindex="0"]')
      ?? element
    initial?.focus()
    const key = (event: KeyboardEvent): void => {
      if (element === null) return
      // Only the top-most layer owns the keyboard; with a dialog opened from a dialog the outer one stays open.
      const openCards = [...document.querySelectorAll<HTMLElement>('[data-dc-modal-card]')]
      if (openCards[openCards.length - 1] !== element || event.defaultPrevented) return
      if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape' && !event.shiftKey) { event.preventDefault(); if (!event.repeat) onCloseRef.current(); return }
      if (event.key !== 'Tab') return
      const items = [...element.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]')]
        .filter((item) => !item.closest('[inert], [hidden]'))
      if (items.length === 0) { event.preventDefault(); element.focus(); return }
      const first = items[0]!; const last = items[items.length - 1]!
      const active = document.activeElement
      if (event.shiftKey && (active === first || active === element || !element.contains(active))) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && (active === last || active === element || !element.contains(active))) { event.preventDefault(); first.focus() }
    }
    window.addEventListener('keydown', key)
    return () => { window.removeEventListener('keydown', key); previous?.focus?.() }
  }, [])
  return createPortal(
    <div data-dc-modal={testId ?? ''} className="dc-modal" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div ref={card} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className="dc-modal-card" data-shortcut-modal="" data-dc-modal-card="" style={width !== undefined ? { width } : wide ? { width: 600 } : undefined}>
        <div className="dc-modal-title">{title}</div>
        {children}
      </div>
    </div>,
    document.body,
  )
}

export function ConfirmDialog(props: {
  readonly title: string
  readonly confirmLabel: string
  readonly cancelLabel: string
  readonly danger?: boolean
  readonly busy?: boolean
  readonly confirmDisabled?: boolean
  readonly onConfirm: () => void
  readonly onCancel: () => void
  readonly children?: ReactNode
}): ReactNode {
  const { title, confirmLabel, cancelLabel, danger, busy, confirmDisabled, onConfirm, onCancel, children } = props
  const autofocus = danger === true ? 'cancel' : 'confirm'
  return (
    <Modal title={title} onClose={() => { if (busy !== true) onCancel() }}>
      <div style={{ lineHeight: 1.6 }} data-dc-confirm-body="">{children}</div>
      <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
        <button type="button" className="dc-btn" onClick={onCancel} disabled={busy === true} data-dc-confirm-cancel="" data-dc-modal-autofocus={autofocus === 'cancel' ? '' : undefined}>{cancelLabel}</button>
        <button type="button" className={cx('dc-btn', danger === true ? 'dc-btn-danger-solid' : 'dc-btn-primary')} onClick={onConfirm} disabled={busy === true || confirmDisabled === true}
          data-dc-confirm-ok="" data-dc-modal-autofocus={autofocus === 'confirm' ? '' : undefined}>{confirmLabel}</button>
      </div>
    </Modal>
  )
}

export interface TabItem {
  readonly id: string
  readonly label: ReactNode
  readonly badge?: ReactNode
  readonly closeLabel?: string
  readonly title?: string
  readonly className?: string
  readonly extra?: Readonly<Record<string, unknown>>
}

export function TabList({ tabs, activeId, onSelect, onClose, label, style, className }: {
  readonly tabs: readonly TabItem[]
  readonly activeId: string | undefined
  readonly onSelect: (id: string) => void
  readonly onClose?: (id: string) => void
  readonly label: string
  readonly style?: CSSProperties
  readonly className?: string
}): ReactNode {
  const strip = useRef<HTMLDivElement>(null)
  const keydown = (event: ReactKeyboardEvent<HTMLElement>, index: number): void => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.key === 'Delete' && onClose !== undefined) {
      const tab = tabs[index]
      if (tab?.closeLabel === undefined) return
      event.preventDefault()
      onClose(tab.id)
      return
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || tabs.length === 0) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
    strip.current?.querySelectorAll<HTMLElement>('[role="tab"]').item(next)?.focus()
    const tab = tabs[next]
    if (tab !== undefined) onSelect(tab.id)
  }
  return (
    <div ref={strip} role="tablist" aria-label={label} className={className} style={style}>
      {tabs.map((tab, index) => {
        const selected = tab.id === activeId
        return (
          <div key={tab.id} id={`dc-tab-${tab.id}`} role="tab" aria-selected={selected} aria-controls={`dc-panel-${tab.id}`}
            tabIndex={selected ? 0 : -1} title={tab.title} data-dc-tab=""
            className={cx('dc-tab', selected && 'dc-tab-active', tab.className)}
            onMouseDown={(event) => { if (event.button === 0) onSelect(tab.id) }}
            onKeyDown={(event) => { keydown(event, index) }}
            {...tab.extra}>
            <span className="dc-tab-label">{tab.label}{tab.badge}</span>
            {tab.closeLabel !== undefined && onClose !== undefined && (
              <button type="button" className="dc-tab-close" tabIndex={-1} aria-label={tab.closeLabel}
                onMouseDown={(event) => { event.stopPropagation() }} onClick={(event) => { event.stopPropagation(); onClose(tab.id) }}>×</button>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function panelProps(id: string): { readonly id: string; readonly role: 'tabpanel'; readonly 'aria-labelledby': string; readonly tabIndex: 0 } {
  return { id: `dc-panel-${id}`, role: 'tabpanel', 'aria-labelledby': `dc-tab-${id}`, tabIndex: 0 }
}

export const SPLITTER_STEP = 16

export function Splitter(props: {
  readonly orientation: 'vertical' | 'horizontal'
  readonly label: string
  readonly onDrag: (delta: number) => void
  readonly onDragStart?: () => void
  readonly onStep: (direction: 1 | -1) => void
  readonly style: CSSProperties
  readonly testId: string
}): ReactNode {
  const { orientation, label, onDrag, onDragStart, onStep, style, testId } = props
  const drag = useRef<{ start: number; previous: number } | null>(null)
  const cursor = orientation === 'vertical' ? 'col-resize' : 'row-resize'
  const onMouseDown = (event: ReactMouseEvent): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const start = orientation === 'vertical' ? event.clientX : event.clientY
    drag.current = { start, previous: 0 }
    onDragStart?.()
    const oldCursor = document.body.style.cursor
    const oldSelect = document.body.style.userSelect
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
      document.body.style.cursor = oldCursor
      document.body.style.userSelect = oldSelect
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
    <div role="separator" aria-orientation={orientation} aria-label={label} title={label} tabIndex={0} className="dc-splitter"
      style={{ ...style, cursor }} data-dc-splitter={orientation} {...{ [testId]: '' }} onMouseDown={onMouseDown} onKeyDown={onKeyDown} />
  )
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard === undefined) throw new Error('clipboard unavailable')
    await navigator.clipboard.writeText(text)
    return true
  } catch { return false }
}
