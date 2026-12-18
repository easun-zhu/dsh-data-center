/**
 * Window-level dialogs portalled to document.body: the generic `Modal` (Escape and the backdrop close it)
 * and the `ConfirmDialog` built on it for destructive actions such as deleting a connection.
 */
import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ui } from '../views/index.ts'

/** A modal over the whole window; Escape and the backdrop close it. */
export function Modal(props: { readonly title: string; readonly onClose: () => void; readonly children: ReactNode }): ReactNode {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') props.onClose() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [props])
  return createPortal(
    <div data-dc-modal="" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose() }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
      <div role="dialog" aria-modal="true" aria-label={props.title}
        style={{ width: 460, maxWidth: 'calc(100vw - 32px)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 12, boxShadow: '0 12px 40px rgba(0,0,0,0.25)', padding: 16, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
        <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>{props.title}</div>
        {props.children}
      </div>
    </div>,
    document.body,
  )
}

export interface ConfirmDialogProps {
  readonly title: string
  readonly confirmLabel: string
  readonly cancelLabel: string
  /** Renders the confirm button in the error colour (irreversible action). */
  readonly danger?: boolean
  readonly busy?: boolean
  readonly onConfirm: () => void
  readonly onCancel: () => void
  readonly children?: ReactNode
}

/** A question with two answers; Escape / backdrop / Cancel all mean "no", Enter means "yes". Nothing runs until confirmed. */
export function ConfirmDialog(props: ConfirmDialogProps): ReactNode {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Enter' && !props.busy) { event.preventDefault(); props.onConfirm() }
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [props])
  return (
    <Modal title={props.title} onClose={props.onCancel}>
      <div style={{ lineHeight: 1.6 }} data-dc-confirm-body="">{props.children}</div>
      <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
        <button type="button" style={ui.button} onClick={props.onCancel} disabled={props.busy} data-dc-confirm-cancel="">{props.cancelLabel}</button>
        <button type="button" style={props.danger === true ? ui.buttonDangerSolid : ui.buttonPrimary} onClick={props.onConfirm} disabled={props.busy} data-dc-confirm-ok="">{props.confirmLabel}</button>
      </div>
    </Modal>
  )
}
