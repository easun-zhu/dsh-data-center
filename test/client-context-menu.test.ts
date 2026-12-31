import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bindGridMenu, connectionTarget, fallbackContextMenu, provideConnectionMenuController, registerDataCenterMenus,
  type ContextMenusLike, type MenuAction, type MenuContribution, type MenuTargetKind,
} from '../packages/data-center/src/client/workbench/context-menu.ts'

function fakeMenus() {
  const contributions = new Map<string, { contribution: MenuContribution<MenuTargetKind>; disposed: boolean }>()
  const opened: { target: unknown; point: { x: number; y: number } }[] = []
  const menus: ContextMenusLike = {
    register: (contribution) => {
      const key = `${contribution.target}/${contribution.id}`
      if (contributions.has(key)) throw new Error(`Duplicate menu contribution: ${key}`)
      const entry = { contribution: contribution as unknown as MenuContribution<MenuTargetKind>, disposed: false }
      contributions.set(key, entry)
      return () => { entry.disposed = true; contributions.delete(key) }
    },
    open: (target, point) => { opened.push({ target, point }) },
    notify: () => undefined,
  }
  const resolve = (kind: MenuTargetKind, value: unknown): readonly MenuAction[] => {
    const entry = [...contributions.values()].find((c) => c.contribution.target === kind)
    return entry === undefined ? [] : entry.contribution.resolve(value as never, new AbortController().signal) as readonly MenuAction[]
  }
  return { menus, contributions, opened, resolve }
}

interface FakeEvent {
  defaultPrevented: boolean
  clientX: number
  clientY: number
  currentTarget: { getBoundingClientRect: () => { left: number; top: number; width: number; height: number }; focus: () => void }
  preventDefault: () => void
}

function event(overrides: Partial<FakeEvent> = {}): FakeEvent {
  return {
    defaultPrevented: false, clientX: 10, clientY: 20,
    currentTarget: { getBoundingClientRect: () => ({ left: 100, top: 200, width: 50, height: 20 }), focus: () => undefined },
    preventDefault() { this.defaultPrevented = true },
    ...overrides,
  }
}

test('fallback trigger: a popup service that is not ready keeps the native menu; a ready one takes the gesture over', () => {
  let service: { open: (target: unknown, point: { x: number; y: number }) => void } | undefined = undefined
  const bindings = fallbackContextMenu((target, point) => { if (service === undefined) return false; service.open(target, point); return true })
  const target = connectionTarget('c1', 'local')
  const native = event()
  bindings.getTriggerProps(target).onContextMenu?.(native as never)
  assert.equal(native.defaultPrevented, false, 'no service: the browser menu stays available')

  const opened: { target: unknown; point: { x: number; y: number } }[] = []
  service = { open: (t, point) => { opened.push({ target: t, point }) } }
  const taken = event({ clientX: 7, clientY: 9 })
  bindings.getTriggerProps(target).onContextMenu?.(taken as never)
  assert.equal(taken.defaultPrevented, true)
  assert.deepEqual(opened, [{ target, point: { x: 7, y: 9 } }])
})

test('fallback trigger: existing handlers run first and a prevented event is left alone', () => {
  const opened: unknown[] = []
  const bindings = fallbackContextMenu((target) => { opened.push(target); return true })
  const target = connectionTarget('c1', 'local')
  const handled = event()
  let ran = false
  bindings.getTriggerProps(target, { onContextMenu: (e) => { ran = true; e.preventDefault() } }).onContextMenu?.(handled as never)
  assert.equal(ran, true)
  assert.equal(opened.length, 0, 'the owner kept the gesture')
  // Without a target resolver there is nothing to open.
  const none = event()
  bindings.getTriggerProps(undefined).onContextMenu?.(none as never)
  assert.equal(none.defaultPrevented, false)
  assert.equal(opened.length, 0)
})

test('fallback trigger: the ContextMenu key opens at the row like a right-click would', () => {
  const opened: { target: unknown; point: { x: number; y: number } }[] = []
  const bindings = fallbackContextMenu((target, point) => { opened.push({ target, point }); return true })
  const target = connectionTarget('c1', 'local')
  const props = bindings.getTriggerProps(target)
  const pressed = { ...event(), key: 'ContextMenu' }
  props.onKeyDown?.(pressed as never)
  assert.equal(pressed.defaultPrevented, true)
  assert.deepEqual(opened, [{ target, point: { x: 112, y: 210 } }])
  const other = { ...event(), key: 'Enter' }
  props.onKeyDown?.(other as never)
  assert.equal(other.defaultPrevented, false)
  assert.equal(opened.length, 1)
})

test('registerDataCenterMenus: one registration per target family, resolved against the same module controllers the workbench wrote', () => {
  const { menus, contributions, resolve } = fakeMenus()
  const dispose = registerDataCenterMenus(menus)
  assert.deepEqual([...contributions.keys()].sort(), [
    'dcConnection/dsh-data-center.connection', 'dcGridCell/dsh-data-center.gridCell', 'dcGridColumn/dsh-data-center.gridColumn', 'dcGridRow/dsh-data-center.gridRow',
  ])
  // No mounted workbench yet: nothing to offer, and nothing throws.
  assert.deepEqual(resolve('dcConnection', { connectionId: 'c1', name: 'local' }), [])
  assert.deepEqual(resolve('dcGridColumn', { tabKey: 'tab-1', column: 'id' }), [])

  // The mounted Workbench publishes its controller: the registered contribution now sees it.
  const disposeController = provideConnectionMenuController({ actions: (value) => [{ id: 'connect', label: `连接 ${value.name}` }] })
  assert.deepEqual(resolve('dcConnection', { connectionId: 'c1', name: 'local' }).map((action) => action.id), ['connect'])
  disposeController()
  assert.deepEqual(resolve('dcConnection', { connectionId: 'c1', name: 'local' }), [])

  // Grid menus resolve against the ResultGrid's binding: sort/pin/filter/copy for a bound column.
  const sorted: string[] = []
  const pins: string[] = []
  const viewedRows: number[] = []
  const viewedCells: string[] = []
  const editedRows: number[] = []
  const deletedRows: number[] = []
  let rowEditDisabled = false
  let boundary: string | undefined
  const disposeGrid = bindGridMenu('tab-1', {
    sortDirection: () => null, sort: (column, direction) => { sorted.push(`${column}:${direction}`) }, filter: () => undefined, hide: () => undefined,
    showAllColumns: () => undefined, autofit: () => undefined, openColumnList: () => undefined, copyColumn: async () => undefined, copyRow: async () => undefined,
    viewRow: (rowIndex) => { viewedRows.push(rowIndex) }, viewCell: (rowIndex, column) => { viewedCells.push(`${rowIndex}:${column}`) },
    rowEditState: () => rowEditDisabled
      ? { canEdit: false, canDelete: false, disabledReason: '当前结果集不可编辑。' }
      : { canEdit: true, canDelete: true },
    editRow: (rowIndex) => { editedRows.push(rowIndex) },
    deleteRow: (rowIndex) => { deletedRows.push(rowIndex) },
    pinBoundary: () => boundary, pinThrough: (column) => { pins.push(column); boundary = column }, unpin: () => { boundary = undefined },
  })
  const column = resolve('dcGridColumn', { tabKey: 'tab-1', column: 'id' })
  assert.deepEqual(column.map((action) => action.id), ['sort-asc', 'sort-desc', 'pin', 'filter', 'autofit', 'hide', 'columns', 'copy-tsv', 'copy-csv', 'copy-json'])
  void column[0]!.run!()
  assert.deepEqual(sorted, ['id:asc'])
  // Freezing through a column adds the unfreeze item and marks the boundary column.
  void column.find((action) => action.id === 'pin')!.run!()
  assert.deepEqual(pins, ['id'])
  const pinned = resolve('dcGridColumn', { tabKey: 'tab-1', column: 'id' })
  assert.deepEqual(pinned.map((action) => action.id), ['sort-asc', 'sort-desc', 'pin', 'unpin', 'filter', 'autofit', 'hide', 'columns', 'copy-tsv', 'copy-csv', 'copy-json'])
  assert.ok(pinned.find((action) => action.id === 'pin')!.label.startsWith('✓ '), 'the boundary column is marked')
  const row = resolve('dcGridRow', { tabKey: 'tab-1', rowIndex: 3 })
  assert.deepEqual(row.map((action) => action.id), ['view-row', 'edit-row', 'delete-row', 'copy-tsv', 'copy-csv', 'copy-json', 'copy-insert', 'copy-markdown'])
  assert.equal(row[0]?.label, '查看当前行…')
  assert.equal(row[1]?.label, '编辑当前行…')
  assert.equal(row[2]?.label, '删除当前行…')
  assert.equal(row[2]?.danger, true)
  assert.equal(row[3]?.separatorBefore, true, 'row actions are separated from the copy actions')
  void row[0]!.run!()
  void row[1]!.run!()
  void row[2]!.run!()
  const cell = resolve('dcGridCell', { tabKey: 'tab-1', rowIndex: 3, column: 'id' })
  assert.deepEqual(cell.map((action) => action.id), ['view', 'view-row', 'edit-row', 'delete-row', 'copy-tsv', 'copy-csv', 'copy-json', 'copy-insert', 'copy-markdown'])
  assert.equal(cell[0]?.label, '查看值…')
  assert.equal(cell[0]?.separatorBefore, undefined, 'viewing the cell value is always the first item')
  assert.equal(cell[1]?.separatorBefore, true, 'the complete row menu follows after a separator')
  assert.equal(cell[4]?.separatorBefore, true, 'copy actions follow the edit/delete actions after a separator')
  void cell[0]!.run!()
  void cell[1]!.run!()
  void cell[2]!.run!()
  void cell[3]!.run!()
  assert.deepEqual(viewedCells, ['3:id'])
  assert.deepEqual(viewedRows, [3, 3])
  assert.deepEqual(editedRows, [3, 3])
  assert.deepEqual(deletedRows, [3, 3])
  rowEditDisabled = true
  const readOnly = resolve('dcGridRow', { tabKey: 'tab-1', rowIndex: 3 })
  assert.equal(readOnly[1]?.disabled, true)
  assert.equal(readOnly[1]?.title, '当前结果集不可编辑。')
  assert.equal(readOnly[2]?.disabled, true)
  disposeGrid()

  // The disposer withdraws every family at once (workbench unmount).
  dispose()
  assert.equal(contributions.size, 0)
})
