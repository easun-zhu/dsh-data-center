/**
 * The tab strip in jsdom (M4 round 9, D34): tablist / tab roles, the roving tab stop, arrow / Home / End
 * selection that moves focus, Delete and the named close button.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TabList, tabPanelProps } from '../../src/client/views/Tabs.tsx'

afterEach(cleanup)

const tabs = [
  { id: 'a', label: 'SQL 1', closeLabel: 'Close SQL 1' },
  { id: 'b', label: 'SQL 2', closeLabel: 'Close SQL 2' },
  { id: 'c', label: 'orders', closeLabel: 'Close orders' },
]

describe('TabList', () => {
  it('is a tablist whose selected tab is the only tab stop; each tab names its panel', () => {
    const { getByRole, getAllByRole } = render(<TabList label="Editor tabs" tabs={tabs} activeId="b" onSelect={() => undefined} onClose={() => undefined} />)
    expect(getByRole('tablist', { name: 'Editor tabs' })).toBeTruthy()
    const items = getAllByRole('tab')
    expect(items.map((item) => item.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    expect(items.map((item) => item.tabIndex)).toEqual([-1, 0, -1])
    expect(items[0]!.getAttribute('aria-controls')).toBe('dc-panel-a')
    expect(tabPanelProps('a')).toEqual({ id: 'dc-panel-a', role: 'tabpanel', 'aria-labelledby': 'dc-tab-a', tabIndex: 0 })
    expect(document.getElementById('dc-tab-a')).toBe(items[0])
  })

  it('ArrowRight / ArrowLeft wrap and select with focus; Home / End jump', () => {
    const onSelect = vi.fn()
    const { getAllByRole } = render(<TabList label="Editor tabs" tabs={tabs} activeId="a" onSelect={onSelect} onClose={() => undefined} />)
    const [a, b, c] = getAllByRole('tab') as HTMLElement[]
    a.focus()
    fireEvent.keyDown(a, { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith('b')
    expect(document.activeElement).toBe(b)
    fireEvent.keyDown(b, { key: 'ArrowLeft' })
    expect(onSelect).toHaveBeenLastCalledWith('a')
    expect(document.activeElement).toBe(a)
    fireEvent.keyDown(a, { key: 'ArrowLeft' })
    expect(onSelect, 'wraps past the first').toHaveBeenLastCalledWith('c')
    expect(document.activeElement).toBe(c)
    fireEvent.keyDown(c, { key: 'Home' })
    expect(document.activeElement).toBe(a)
    fireEvent.keyDown(a, { key: 'End' })
    expect(document.activeElement).toBe(c)
    onSelect.mockClear()
    fireEvent.keyDown(c, { key: 'ArrowRight', ctrlKey: true })
    expect(onSelect, 'Ctrl+Arrow is not a roam').not.toHaveBeenCalled()
    fireEvent.keyDown(c, { key: 'ArrowRight', isComposing: true })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('Delete closes a closable tab; the close button is named and outside the Tab order; clicking it does not select the tab', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const { getAllByRole } = render(<TabList label="Editor tabs" tabs={[...tabs, { id: 'd', label: 'fixed' }]} activeId="a" onSelect={onSelect} onClose={onClose} />)
    const [a, , , d] = getAllByRole('tab') as HTMLElement[]
    fireEvent.keyDown(a, { key: 'Delete' })
    expect(onClose).toHaveBeenCalledWith('a')
    fireEvent.keyDown(d, { key: 'Delete' })
    expect(onClose, 'a tab without a close label stays').toHaveBeenCalledTimes(1)
    const close = a.querySelector('button')!
    expect(close.getAttribute('aria-label')).toBe('Close SQL 1')
    expect(close.tabIndex).toBe(-1)
    fireEvent.mouseDown(close, { button: 0 })
    fireEvent.click(close)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onClose).toHaveBeenLastCalledWith('a')
  })

  it('clicking a tab selects it; a right-click does not', () => {
    const onSelect = vi.fn()
    const { getAllByRole } = render(<TabList label="Editor tabs" tabs={tabs} activeId="a" onSelect={onSelect} />)
    const [, b] = getAllByRole('tab') as HTMLElement[]
    fireEvent.mouseDown(b, { button: 2 })
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.mouseDown(b, { button: 0 })
    expect(onSelect).toHaveBeenCalledWith('b')
  })
})
