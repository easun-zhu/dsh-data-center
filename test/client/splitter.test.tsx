/**
 * The drag splitter (M4 round 13) in jsdom: a named, focusable separator whose arrow keys step, whose drag
 * reports the pointer's travel since the press, and which leaves the window's cursor as it found it.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SPLITTER_STEP, Splitter } from '../../src/client/page/Splitter.tsx'

afterEach(() => { cleanup(); document.body.style.cursor = ''; document.body.style.userSelect = '' })

describe('Splitter', () => {
  it('is a named separator with the orientation it was given; a non-main button does not start a drag', () => {
    const onDrag = vi.fn()
    const onDragStart = vi.fn()
    const { getByRole } = render(<Splitter orientation="vertical" label="Resize the list" onDrag={onDrag} onDragStart={onDragStart} onStep={() => undefined} style={{}} testId="data-dc-x-splitter" />)
    const separator = getByRole('separator', { name: 'Resize the list' })
    expect(separator.getAttribute('aria-orientation')).toBe('vertical')
    expect(separator.tabIndex).toBe(0)
    expect(separator.getAttribute('data-dc-x-splitter')).toBe('')
    expect(separator.getAttribute('data-dc-splitter')).toBe('vertical')
    fireEvent.mouseDown(separator, { button: 2, clientX: 100 })
    expect(onDragStart).not.toHaveBeenCalled()
  })

  it('a drag reports travel since the press on every move, in the orientation\'s axis, and restores the window cursor afterwards', () => {
    const onDrag = vi.fn()
    const onDragStart = vi.fn()
    const { getByRole } = render(<Splitter orientation="vertical" label="Resize" onDrag={onDrag} onDragStart={onDragStart} onStep={() => undefined} style={{}} testId="data-dc-x-splitter" />)
    const separator = getByRole('separator')
    fireEvent.mouseDown(separator, { button: 0, clientX: 100, clientY: 50 })
    expect(onDragStart).toHaveBeenCalledTimes(1)
    expect(document.body.style.cursor).toBe('col-resize')
    expect(document.body.style.userSelect).toBe('none')
    fireEvent.mouseMove(window, { clientX: 130, clientY: 500 })
    expect(onDrag).toHaveBeenLastCalledWith(30)
    fireEvent.mouseMove(window, { clientX: 130, clientY: 900 })
    expect(onDrag, 'a move that changes nothing in the axis reports nothing').toHaveBeenCalledTimes(1)
    fireEvent.mouseMove(window, { clientX: 90, clientY: 500 })
    expect(onDrag).toHaveBeenLastCalledWith(-10)
    fireEvent.mouseUp(window)
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    fireEvent.mouseMove(window, { clientX: 200 })
    expect(onDrag, 'after the release the window is no longer listened to').toHaveBeenCalledTimes(2)
  })

  it('arrow keys step along the orientation: Right / Down forward, Left / Up back; modified keys and Enter do nothing', () => {
    const onStep = vi.fn()
    const vertical = render(<Splitter orientation="vertical" label="v" onDrag={() => undefined} onStep={onStep} style={{}} testId="data-dc-v" />).getByRole('separator')
    fireEvent.keyDown(vertical, { key: 'ArrowRight' })
    expect(onStep).toHaveBeenLastCalledWith(1)
    fireEvent.keyDown(vertical, { key: 'ArrowLeft' })
    expect(onStep).toHaveBeenLastCalledWith(-1)
    fireEvent.keyDown(vertical, { key: 'ArrowDown' })
    fireEvent.keyDown(vertical, { key: 'Enter' })
    fireEvent.keyDown(vertical, { key: 'ArrowRight', ctrlKey: true })
    expect(onStep, 'only the vertical pair, unmodified').toHaveBeenCalledTimes(2)
    cleanup()
    const horizontal = render(<Splitter orientation="horizontal" label="h" onDrag={() => undefined} onStep={onStep} style={{}} testId="data-dc-h" />).getByRole('separator')
    expect(horizontal.getAttribute('aria-orientation')).toBe('horizontal')
    fireEvent.keyDown(horizontal, { key: 'ArrowDown' })
    expect(onStep).toHaveBeenLastCalledWith(1)
    fireEvent.keyDown(horizontal, { key: 'ArrowUp' })
    expect(onStep).toHaveBeenLastCalledWith(-1)
    fireEvent.keyDown(horizontal, { key: 'ArrowRight' })
    expect(onStep, 'only the horizontal pair').toHaveBeenCalledTimes(4)
    expect(SPLITTER_STEP).toBe(16)
  })
})
