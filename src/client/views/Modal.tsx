/**
 * Window-level dialogs portalled to document.body: the generic `Modal` (Escape and the backdrop close it)
 * and the `ConfirmDialog` built on it for destructive actions such as deleting a connection.
 *
 * Modal semantics (M4 round 9, D34) come from `useModalLayer`: the top-most dialog alone answers Escape,
 * Tab wraps inside it, an input method's closing key is ignored, focus lands on `[data-dc-modal-autofocus]`
 * and returns to the invoking control on close. `data-shortcut-modal` is what DSH's shortcut service reads
 * to hold back `page`-region commands while a dialog is open.
 */
import { useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cx, ui } from './styles.ts'
import { useModalLayer } from './modalLayer.ts'

/** A modal over the whole window; Escape and the backdrop close it. */
export function Modal(props: { readonly title: string; readonly onClose: () => void; readonly children: ReactNode }): ReactNode {
  const { title, onClose, children } = props
  const card = useRef<HTMLDivElement>(null)
  useModalLayer(card, true, onClose)
  return createPortal(
    <div data-dc-modal="" className="dc-modal" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div ref={card} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className="dc-modal-card" data-shortcut-modal="" data-dc-modal-card="">
        <div className="dc-modal-title">{title}</div>
        {children}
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

/**
 * A question with two answers; Escape / backdrop / Cancel all mean "no", Enter means "yes". Nothing runs
 * until confirmed. Enter confirms because the confirm button is the dialog's first focus
 * (`data-dc-modal-autofocus`) and a focused button answers Enter natively — Enter on the Cancel button
 * cancels, which is what a keyboard user expects from the button under their focus. A destructive
 * question (danger) starts on Cancel instead: the least destructive action is the safe default (ARIA APG).
 */
export function ConfirmDialog(props: ConfirmDialogProps): ReactNode {
  const { title, confirmLabel, cancelLabel, danger, busy, onConfirm, onCancel, children } = props
  const autofocus = danger === true ? 'cancel' : 'confirm'
  return (
    <Modal title={title} onClose={() => { if (!busy) onCancel() }}>
      <div style={{ lineHeight: 1.6 }} data-dc-confirm-body="">{children}</div>
      <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
        <button type="button" className="dc-btn" onClick={onCancel} disabled={busy} data-dc-confirm-cancel="" data-dc-modal-autofocus={autofocus === 'cancel' ? '' : undefined}>{cancelLabel}</button>
        <button type="button" className={cx('dc-btn', danger === true ? 'dc-btn-danger-solid' : 'dc-btn-primary')} onClick={onConfirm} disabled={busy}
          data-dc-confirm-ok="" data-dc-modal-autofocus={autofocus === 'confirm' ? '' : undefined}>{confirmLabel}</button>
      </div>
    </Modal>
  )
}
