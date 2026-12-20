/**
 * Modal keyboard ownership and focus lifetime (M4 round 9, D34) — the semantics of DSH's `useModalLayer`
 * (ui-primitives), ported because a third-party package cannot import the primitive at runtime:
 *   - only the top-most dialog answers Escape (a dialog opened from a dialog owns it; the one behind stays);
 *   - Tab / Shift+Tab wrap inside the dialog, so the page behind is never reached by keyboard;
 *   - nothing happens while an input method is composing (the Escape that closes a CJK candidate window
 *     must not close the dialog), nor with Ctrl / Alt / Meta held;
 *   - focus lands on `[data-dc-modal-autofocus]` when the dialog opens (React's `autoFocus` runs before
 *     this layer can see the invoking control, so the attribute is the supported way), and returns to the
 *     invoking control when the dialog closes — without a focus ring, the way DSH does automatic focus
 *     (`data-dc-automatic-focus` suppresses the outline until the next navigation key).
 */
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { FOCUSABLE_SELECTOR, tabWrapTarget } from './keyboard.ts'

interface Layer {
  readonly element: HTMLElement
  close: () => void
}

/** Open layers per document, innermost last. */
const layers = new WeakMap<Document, Layer[]>()

/** Composition lifetime: a keydown during, or right after, a composition is not the user's shortcut. */
function observeComposition(document: Document): { guards(event: KeyboardEvent): boolean; dispose(): void } {
  let composing = false
  let ended = false
  const start = (): void => { composing = true }
  const end = (): void => { composing = false; ended = true }
  const release = (): void => { ended = false }
  const blur = (): void => { composing = false; ended = false }
  document.addEventListener('compositionstart', start, true)
  document.addEventListener('compositionend', end, true)
  document.addEventListener('keyup', release, true)
  document.defaultView?.addEventListener('blur', blur)
  return {
    guards: (event) => {
      const guarded = composing || ended || event.isComposing || event.keyCode === 229
      ended = false
      return guarded
    },
    dispose: () => {
      document.removeEventListener('compositionstart', start, true)
      document.removeEventListener('compositionend', end, true)
      document.removeEventListener('keyup', release, true)
      document.defaultView?.removeEventListener('blur', blur)
    },
  }
}

const navigationKeys = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])
const releases = new WeakMap<HTMLElement, () => void>()

/** Focus without a ring until the next navigation key or blur (the ring would only say "focus moved", which the user did not do). */
export function focusWithoutRing(element: HTMLElement, options?: FocusOptions): void {
  releases.get(element)?.()
  const release = (): void => {
    element.removeAttribute('data-dc-automatic-focus')
    element.removeEventListener('blur', release)
    element.removeEventListener('keydown', navigate, true)
    releases.delete(element)
  }
  const navigate = (event: KeyboardEvent): void => {
    if (!event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey && navigationKeys.has(event.key)) release()
  }
  releases.set(element, release)
  element.setAttribute('data-dc-automatic-focus', '')
  element.addEventListener('blur', release)
  element.addEventListener('keydown', navigate, true)
  element.focus(options)
  if (!element.matches(':focus')) release()
}

/** Whether `anchor` sits behind the top-most open dialog and must yield the keyboard to it. */
export function isBehindModal(anchor: HTMLElement | null): boolean {
  if (anchor === null) return false
  const stack = layers.get(anchor.ownerDocument)
  const top = stack?.[stack.length - 1]
  return top !== undefined && !top.element.contains(anchor)
}

/** The number of dialogs currently registered on `document` (tests and the status bar). */
export function modalDepth(document: Document): number {
  return layers.get(document)?.length ?? 0
}

/**
 * Give the dialog at `dialog` Escape and Tab ownership while `open`, and restore focus afterwards.
 * Callers pass the dialog element of a portal; the stack is keyed by the element's document.
 */
export function useModalLayer(dialog: RefObject<HTMLElement | null>, open: boolean, onClose: () => void): void {
  const close = useRef(onClose)
  const pendingRestore = useRef<HTMLElement | undefined>(undefined)
  close.current = onClose
  useLayoutEffect(() => {
    const element = dialog.current
    const target = pendingRestore.current
    pendingRestore.current = undefined
    // Closing: focus still inside the dialog goes back to the invoking control, unless that is gone or hidden.
    if (!open && element !== null && element !== undefined) {
      const document = element.ownerDocument
      if (element.contains(document.activeElement) && target !== undefined && target.isConnected && !target.closest('[inert], [hidden]') && !isBehindModal(target)) {
        focusWithoutRing(target, { preventScroll: true })
      }
      return
    }
    if (!open || element === null || element === undefined) return
    const document = element.ownerDocument
    const composition = observeComposition(document)
    const previous = document.activeElement
    const stack = layers.get(document) ?? []
    layers.set(document, stack)
    const layer: Layer = { element, close: () => { close.current() } }
    stack.push(layer)
    const initial = element.querySelector<HTMLElement>('[data-dc-modal-autofocus]')
      ?? element.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
      ?? element
    if (!element.contains(document.activeElement)) focusWithoutRing(initial)
    const keydown = (event: KeyboardEvent): void => {
      if (stack[stack.length - 1] !== layer || event.defaultPrevented || composition.guards(event) || event.ctrlKey || event.altKey || event.metaKey) return
      if (event.key === 'Escape' && !event.shiftKey) {
        event.preventDefault()
        if (!event.repeat) close.current()
        return
      }
      if (event.key !== 'Tab') return
      const wrap = tabWrapTarget(event, element, document.activeElement)
      if (wrap === null) return
      event.preventDefault()
      const items = [...element.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((item) => !item.closest('[inert], [hidden]'))
      const destination = wrap === 'first' ? items[0] ?? element : items[items.length - 1] ?? element
      destination.focus()
    }
    document.addEventListener('keydown', keydown)
    return () => {
      composition.dispose()
      const wasTop = stack[stack.length - 1] === layer
      const position = stack.indexOf(layer)
      if (position >= 0) stack.splice(position, 1)
      document.removeEventListener('keydown', keydown)
      if (stack.length === 0) layers.delete(document)
      if (wasTop) {
        const restore = previous instanceof HTMLElement && previous.isConnected ? previous : stack[stack.length - 1]?.element
        if (restore !== undefined) {
          pendingRestore.current = restore
          focusWithoutRing(restore)
        }
      }
    }
  }, [dialog, open])
}
