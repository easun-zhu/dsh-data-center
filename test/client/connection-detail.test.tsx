/**
 * The connection detail in jsdom (review P1-2): only the active editor tab is mounted, so switching tabs
 * unmounts this tree. Its position — 库, the open table, its section, the table filter — lives in the nav
 * store, so a remount finds it where it was, 「←」 after a remount still lands on the right list, an
 * object-search hit reaches the detail before it is ever mounted, and the UI writes the store.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectionView, TableDescription } from '../../src/shared/index.ts'
import type { DatabaseApi } from '../../src/client/remote/index.ts'
import { ConnectionDetail } from '../../src/client/page/ConnectionDetail.tsx'
import { WorkbenchProvider } from '../../src/client/page/context.tsx'
import { createBrowseStore, createDetailNavStore, createStore, createTableEditStore, EMPTY_BROWSE, tableKey, type ConnectionsState, type DetailNavStore, type Workbench } from '../../src/client/stores/index.ts'

afterEach(cleanup)

const connection: ConnectionView = { id: 'c1', name: 'local84', engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: 3306, user: 'root', database: 'app', auth: { kind: 'none' }, credentialConfigured: false, tls: 'disabled', readOnly: false, revision: 1, environment: '', color: 'neutral' }
const description = (table: string): TableDescription => ({
  database: 'app', table, kind: 'table', engine: 'InnoDB', comment: '', rowIdentity: 'primary-key',
  columns: [{ name: 'id', ordinal: 1, type: 'int', nullable: false, defaultValue: null, extra: '', comment: '', primaryKeyPosition: 1 }],
  indexes: [{ name: 'PRIMARY', kind: 'primary', method: 'BTREE', columns: ['id'], comment: '' }],
  foreignKeys: [],
})
const orders = tableKey({ database: 'app', table: 'orders' })
const items = tableKey({ database: 'app', table: 'items' })
const t = (key: string): string => key

/** A connected `c1` with two 库 and `app`'s two tables already listed and described: nothing here needs the Host. */
function fixture(): { wb: Workbench; nav: DetailNavStore } {
  const browse = createBrowseStore({} as DatabaseApi)
  browse.set({ c1: {
    ...EMPTY_BROWSE,
    databases: [{ name: 'app', defaultCharacterSet: 'utf8mb4' }, { name: 'other', defaultCharacterSet: 'utf8mb4' }],
    tables: { app: [{ name: 'orders', kind: 'table', engine: 'InnoDB' }, { name: 'items', kind: 'table', engine: 'InnoDB' }] },
    descriptions: { [orders]: description('orders'), [items]: description('items') },
    ddls: { [items]: 'CREATE TABLE `items` (`id` int NOT NULL)' },
  } })
  const connections = createStore<ConnectionsState>({ phase: 'ready', items: [connection], selectedId: 'c1', saving: false, test: { state: 'idle' }, error: null, browse: { c1: { state: 'connected' } }, deleteRequest: null, formRequest: null, query: '' })
  const detailNav = createDetailNavStore()
  const wb = { connections, browse, detailNav, tableEdit: createTableEditStore({} as DatabaseApi) } as unknown as Workbench
  return { wb, nav: detailNav }
}
const show = (wb: Workbench) => render(<WorkbenchProvider workbench={wb}><ConnectionDetail t={t} connectionId="c1" /></WorkbenchProvider>)
const selectedDatabase = (): string | null => document.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('data-dc-database') ?? null
const selectedSection = (): string | null => document.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-dc-section') ?? null
const openTable = (): string | null => document.querySelector('[data-dc-table-detail]')?.getAttribute('data-dc-table') ?? null

describe('ConnectionDetail', () => {
  it('finds the 库, the open table, its section and the table filter where they were after the tab switch that unmounted it', () => {
    const { wb, nav } = fixture()
    nav.pickDatabase('c1', 'app')
    nav.setTableFilter('c1', 'ord')
    nav.openTable('c1', { kind: 'table', name: 'orders' })
    nav.setTableSection('c1', 'indexes')
    const first = show(wb)
    expect(selectedDatabase()).toBe('app')
    expect(openTable()).toBe('orders')
    expect(selectedSection()).toBe('indexes')
    // EditorTabs mounts only the active tab: switching away unmounts the detail, coming back mounts a new tree.
    first.unmount()
    show(wb)
    expect(selectedDatabase()).toBe('app')
    expect(openTable(), 'the table is still open').toBe('orders')
    expect(selectedSection(), 'on the section it was left on').toBe('indexes')
    fireEvent.click(document.querySelector('[data-dc-table-back]')!)
    expect(openTable()).toBeNull()
    expect(selectedDatabase()).toBe('app')
    expect(selectedSection()).toBe('tables')
    expect((document.querySelector('[data-dc-tables-filter]') as HTMLInputElement).value).toBe('ord')
    expect(document.querySelector('[data-dc-tables] [data-dc-table="orders"]')).not.toBeNull()
    expect(document.querySelector('[data-dc-tables] [data-dc-table="items"]'), 'the filter still applies').toBeNull()
  })

  it('lands on an object-search hit filed before the detail was mounted, on the section the hit names', () => {
    const { wb, nav } = fixture()
    nav.showObject('c1', { database: 'app', name: 'items', kind: 'table' }, 'ddl')
    show(wb)
    expect(selectedDatabase()).toBe('app')
    expect(openTable()).toBe('items')
    expect(selectedSection()).toBe('ddl')
    expect(document.querySelector('[data-dc-ddl]')?.textContent).toContain('CREATE TABLE `items`')
  })

  it('writes the store from the UI: a 库 pick, a section pick, a table opened from the list', () => {
    const { wb, nav } = fixture()
    show(wb)
    expect(nav.getSnapshot().c1).toBeUndefined()
    fireEvent.mouseDown(document.querySelector('[data-dc-database="other"]')!, { button: 0 })
    expect(nav.getSnapshot().c1?.database).toBe('other')
    expect(selectedDatabase()).toBe('other')
    fireEvent.mouseDown(document.querySelector('[data-dc-database="app"]')!, { button: 0 })
    fireEvent.mouseDown(document.querySelector('[role="tab"][data-dc-section="sessions"]')!, { button: 0 })
    expect(nav.getSnapshot().c1?.section).toBe('sessions')
    fireEvent.mouseDown(document.querySelector('[role="tab"][data-dc-section="tables"]')!, { button: 0 })
    fireEvent.click(document.querySelector('[data-dc-table-open="orders"]')!)
    expect(nav.getSnapshot().c1?.target).toEqual({ kind: 'table', name: 'orders' })
    expect(nav.getSnapshot().c1?.section).toBe('tables')
    expect(openTable()).toBe('orders')
  })
})
