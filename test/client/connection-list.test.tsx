/**
 * The connection list in jsdom (M4 round 9, D34): listbox / option roles with the selected row as the
 * tab stop, arrow roaming that wraps, Enter = choose and connect, Space = choose only, the Menu key and
 * Shift+F10 opening the row's context menu where the row is, and the accessible name of a row.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionView } from '../../src/shared/index.ts'
import { ConnectionList } from '../../src/client/page/ConnectionList.tsx'

afterEach(cleanup)

const view = (id: string, patch: Partial<ConnectionView>): ConnectionView => ({
  id, name: id, engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: 3306, user: 'root', database: 'app', auth: { kind: 'none' }, credentialConfigured: false, tls: 'disabled', readOnly: false, revision: 1, environment: '', color: 'neutral', ...patch,
})
const items = [
  view('prod', { name: 'Orders PROD', environment: 'prod', color: 'error' }),
  view('uat', { name: 'orders uat', environment: 'uat', color: 'warn' }),
  view('local', { name: 'local84' }),
]
const t = (key: string): string => key

describe('ConnectionList', () => {
  it('is a listbox whose rows are options named "name · address · state"; the selected row is the tab stop', () => {
    const { getByRole, getAllByRole } = render(
      <ConnectionList t={t} items={items} selectedId="uat" cursorId={null} browse={{ prod: { state: 'connected' } }} triggerProps={() => ({})}
        onActivate={() => undefined} onSelect={() => undefined} onOpen={() => undefined} />,
    )
    expect(getByRole('listbox', { name: 'connections.listLabel' })).toBeTruthy()
    const options = getAllByRole('option') as HTMLElement[]
    expect(options).toHaveLength(3)
    expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    expect(options.map((option) => option.tabIndex)).toEqual([-1, 0, -1])
    expect(options[0]!.getAttribute('aria-label')).toBe('Orders PROD · 127.0.0.1:3306/app · connections.state.connected · prod')
    expect(options[2]!.getAttribute('aria-label')).toBe('local84 · 127.0.0.1:3306/app · connections.state.disconnected')
  })

  it('with nothing selected the first row is the stop; the search cursor makes its row the stop', () => {
    const first = render(<ConnectionList t={t} items={items} selectedId={null} cursorId={null} browse={{}} triggerProps={() => ({})} onActivate={() => undefined} onSelect={() => undefined} onOpen={() => undefined} />)
    expect(first.getAllByRole('option').map((option) => option.tabIndex)).toEqual([0, -1, -1])
    cleanup()
    const second = render(<ConnectionList t={t} items={items} selectedId={null} cursorId="local" browse={{}} triggerProps={() => ({})} onActivate={() => undefined} onSelect={() => undefined} onOpen={() => undefined} />)
    expect(second.getAllByRole('option').map((option) => option.tabIndex)).toEqual([-1, -1, 0])
  })

  it('ArrowDown / ArrowUp move focus (wrapping), Home / End jump; Enter activates, Space only selects', () => {
    const onActivate = vi.fn()
    const onSelect = vi.fn()
    const { getAllByRole } = render(<ConnectionList t={t} items={items} selectedId="prod" cursorId={null} browse={{}} triggerProps={() => ({})} onActivate={onActivate} onSelect={onSelect} onOpen={() => undefined} />)
    const [prod, uat, local] = getAllByRole('option') as HTMLElement[]
    prod.focus()
    fireEvent.keyDown(prod, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(uat)
    fireEvent.keyDown(uat, { key: 'End' })
    expect(document.activeElement).toBe(local)
    fireEvent.keyDown(local, { key: 'ArrowDown' })
    expect(document.activeElement, 'wraps to the first row').toBe(prod)
    fireEvent.keyDown(prod, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(local)
    fireEvent.keyDown(local, { key: 'Home' })
    expect(document.activeElement).toBe(prod)
    fireEvent.keyDown(prod, { key: ' ' })
    expect(onSelect).toHaveBeenCalledWith('prod')
    expect(onActivate).not.toHaveBeenCalled()
    fireEvent.keyDown(prod, { key: 'Enter' })
    expect(onActivate).toHaveBeenCalledWith('prod')
    expect(document.activeElement).toBe(prod)
  })

  it('the Menu key and Shift+F10 open the row menu through the trigger props, at the row', () => {
    const onContextMenu = vi.fn()
    const { getAllByRole } = render(<ConnectionList t={t} items={items} selectedId="prod" cursorId={null} browse={{}} triggerProps={() => ({ onContextMenu })} onActivate={() => undefined} onSelect={() => undefined} onOpen={() => undefined} />)
    const [, uat] = getAllByRole('option') as HTMLElement[]
    uat.focus()
    fireEvent.keyDown(uat, { key: 'ContextMenu' })
    expect(onContextMenu).toHaveBeenCalledTimes(1)
    const first = onContextMenu.mock.calls[0]![0] as MouseEvent
    expect(first.type).toBe('contextmenu')
    expect(first.target).toBe(uat)
    fireEvent.keyDown(uat, { key: 'F10', shiftKey: true })
    expect(onContextMenu).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(uat, { key: 'F10' })
    expect(onContextMenu, 'F10 alone is the browser\'s menu key').toHaveBeenCalledTimes(2)
  })

  it('a left click activates (connect), a right click only selects, a double-click opens the detail', () => {
    const onActivate = vi.fn()
    const onSelect = vi.fn()
    const onOpen = vi.fn()
    const { getAllByRole } = render(<ConnectionList t={t} items={items} selectedId={null} cursorId={null} browse={{}} triggerProps={() => ({})} onActivate={onActivate} onSelect={onSelect} onOpen={onOpen} />)
    const [prod] = getAllByRole('option') as HTMLElement[]
    fireEvent.mouseDown(prod, { button: 0 })
    expect(onActivate).toHaveBeenCalledWith('prod')
    fireEvent.mouseDown(prod, { button: 2 })
    expect(onSelect).toHaveBeenCalledWith('prod')
    expect(onActivate).toHaveBeenCalledTimes(1)
    fireEvent.doubleClick(prod)
    expect(onOpen).toHaveBeenCalledWith('prod')
    expect(prod.querySelector('[data-dc-env-bar]')).not.toBeNull(), 'a labelled connection carries its tint bar'
  })
})
