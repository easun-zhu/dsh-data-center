/**
 * The modal layer in jsdom (M4 round 9, D34): what DSH's `useModalLayer` promises, now in our port —
 * initial focus on `[data-dc-modal-autofocus]`, Tab wrapping inside the dialog, Escape answered by the
 * top-most dialog only and never during an input-method composition, focus returning to the invoking
 * control when the dialog closes.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'
import { ConfirmDialog, Modal } from '../../src/client/views/Modal.tsx'
import { modalDepth } from '../../src/client/views/modalLayer.ts'

afterEach(() => { cleanup(); document.body.innerHTML = '' })

function key(target: Element | Document | Window, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  fireEvent(target, event)
  return event
}

describe('Modal', () => {
  it('portals a labelled dialog into the body and focuses the control marked for it', () => {
    const { getByRole } = render(
      <Modal title="Rename" onClose={() => undefined}>
        <input data-testid="first" />
        <button type="button" data-dc-modal-autofocus="">Save</button>
      </Modal>,
    )
    const dialog = getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-label')).toBe('Rename')
    expect(dialog.hasAttribute('data-shortcut-modal')).toBe(true)
    expect(document.activeElement?.textContent).toBe('Save')
    expect(modalDepth(document)).toBe(1)
  })

  it('without a marked control the first focusable one is focused; the dialog itself when there is none', () => {
    const first = render(<Modal title="A" onClose={() => undefined}><input data-testid="first" /><button type="button">x</button></Modal>)
    expect(document.activeElement).toBe(first.getByTestId('first'))
    cleanup()
    const second = render(<Modal title="B" onClose={() => undefined}>just text</Modal>)
    expect(document.activeElement).toBe(second.getByRole('dialog'))
  })

  it('wraps Tab and Shift+Tab at the dialog edges and leaves the inner stops to the browser', () => {
    const { getByText } = render(
      <div>
        <button type="button">behind</button>
        <Modal title="A" onClose={() => undefined}><button type="button">one</button><button type="button">two</button></Modal>
      </div>,
    )
    const one = getByText('one') as HTMLElement
    const two = getByText('two') as HTMLElement
    two.focus()
    key(two, 'Tab')
    expect(document.activeElement, 'Tab on the last stop wraps to the first').toBe(one)
    one.focus()
    key(one, 'Tab', { shiftKey: true })
    expect(document.activeElement, 'Shift+Tab on the first stop wraps to the last').toBe(two)
    two.focus()
    const between = key(two, 'Tab', { shiftKey: true })
    expect(between.defaultPrevented, "Shift+Tab from the last stop is the browser's move to the one before it").toBe(false)
    expect(document.activeElement).toBe(two)
    one.focus()
    const inner = key(one, 'Tab')
    expect(inner.defaultPrevented, 'between inner stops the browser moves focus itself').toBe(false)
    expect(document.activeElement, 'jsdom performs no default Tab traversal; the layer did not move focus either').toBe(one)
  })

  it('Escape closes once (a held key does not repeat) and leaves defaultPrevented set', () => {
    const onClose = vi.fn()
    const { getByRole } = render(<Modal title="A" onClose={onClose}><button type="button">x</button></Modal>)
    const dialog = getByRole('dialog')
    const event = key(dialog, 'Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
    fireEvent.keyDown(dialog, { key: 'Escape', repeat: true })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('ignores Escape with Ctrl / Alt / Meta, Shift+Escape, and any key during or right after an IME composition', () => {
    const onClose = vi.fn()
    const { getByRole } = render(<Modal title="A" onClose={onClose}><button type="button">x</button></Modal>)
    const dialog = getByRole('dialog')
    key(dialog, 'Escape', { ctrlKey: true })
    key(dialog, 'Escape', { altKey: true })
    key(dialog, 'Escape', { metaKey: true })
    key(dialog, 'Escape', { shiftKey: true })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.compositionStart(dialog)
    key(dialog, 'Escape', { isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.compositionEnd(dialog)
    key(dialog, 'Escape')
    expect(onClose, 'the keydown right after compositionend is the IME closing, not the user').not.toHaveBeenCalled()
    key(dialog, 'Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('only the top-most dialog answers Escape; closing it hands ownership back to the one behind', () => {
    const inner = vi.fn()
    const outer = vi.fn()
    function Stacked(): ReactNode {
      const [openInner, setOpenInner] = useState(false)
      const [openOuter, setOpenOuter] = useState(true)
      return (
        <>
          {openOuter && (
            <Modal title="outer" onClose={() => { outer(); setOpenOuter(false) }}>
              <button type="button" onClick={() => setOpenInner(true)}>open inner</button>
              {openInner && <Modal title="inner" onClose={() => { inner(); setOpenInner(false) }}><button type="button">inner button</button></Modal>}
            </Modal>
          )}
        </>
      )
    }
    const { getAllByRole, getByText, queryByRole } = render(<Stacked />)
    fireEvent.click(getByText('open inner'))
    expect(getAllByRole('dialog')).toHaveLength(2)
    expect(modalDepth(document)).toBe(2)
    key(document, 'Escape')
    expect(inner).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
    expect(queryByRole('dialog', { name: 'inner' })).toBeNull()
    expect(modalDepth(document)).toBe(1)
    key(document, 'Escape')
    expect(outer).toHaveBeenCalledTimes(1)
    expect(modalDepth(document)).toBe(0)
  })

  it('returns focus to the invoking control when it closes, without a focus ring', () => {
    function Host(): ReactNode {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" data-testid="opener" onClick={() => setOpen(true)}>open</button>
          {open && <Modal title="A" onClose={() => setOpen(false)}><button type="button" data-dc-modal-autofocus="">inside</button></Modal>}
        </div>
      )
    }
    const { getByTestId, queryByRole } = render(<Host />)
    const opener = getByTestId('opener') as HTMLElement
    opener.focus()
    fireEvent.click(opener)
    expect(document.activeElement?.textContent).toBe('inside')
    act(() => { key(document, 'Escape') })
    expect(queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
    expect(opener.hasAttribute('data-dc-automatic-focus')).toBe(true)
    fireEvent.keyDown(opener, { key: 'Tab' })
    expect(opener.hasAttribute('data-dc-automatic-focus'), 'the next navigation key brings the ring back').toBe(false)
  })

  it('ConfirmDialog starts on the confirm button, or on Cancel for a destructive question', () => {
    render(<ConfirmDialog title="Sure?" confirmLabel="Yes" cancelLabel="No" onConfirm={() => undefined} onCancel={() => undefined}>body</ConfirmDialog>)
    expect(document.activeElement?.textContent).toBe('Yes')
    cleanup()
    render(<ConfirmDialog title="Delete?" confirmLabel="Delete" cancelLabel="Cancel" danger onConfirm={() => undefined} onCancel={() => undefined}>body</ConfirmDialog>)
    expect(document.activeElement?.textContent).toBe('Cancel')
  })
})
