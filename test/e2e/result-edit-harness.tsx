/** Browser harness for single-row result editing: add-row modal, edit-row modal and delete confirmation. */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchContext, type WorkbenchContextValue } from '../../packages/data-center/src/client/workbench/bridge.ts'
import { ResultGrid } from '../../packages/data-center/src/client/workbench/ResultGrid.tsx'
import * as resultEditModule from '../../packages/data-center/src/client/workbench/ResultEditor.tsx'
import { gridMenuActionsFor } from '../../packages/data-center/src/client/workbench/context-menu.ts'
import { createStateStore } from '../../packages/data-center/src/client/store/store.ts'
import css from '../../packages/data-center/src/client/workbench.css'
import type { CellValue, ColumnMetadata, ObjectDescription, ResultEditBinding, ResultSetInfo, TableEditBatchRequest } from '../../packages/data-center/src/shared/types.ts'

interface State {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  operations?: {
    readonly insert: readonly unknown[] | undefined
    readonly update: readonly unknown[] | undefined
    readonly delete: readonly unknown[] | undefined
  }
  previews: number
  refreshes: number
  notices: string[]
}
const state: State = { done: false, phase: 'boot', errors: [], checks: {}, previews: 0, refreshes: 0, notices: [] }
;(window as unknown as { __dcResultEditE2e: State }).__dcResultEditE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })
const style = document.createElement('style')
style.textContent = css
document.head.appendChild(style)
;(globalThis as unknown as { __dshDataCenterRequire?: { async(specifier: string): Promise<unknown> } }).__dshDataCenterRequire = {
  async: async (specifier) => {
    if (specifier !== './client.result-edit.js') throw new Error(`unexpected chunk request ${specifier}`)
    return resultEditModule
  },
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate: () => boolean, label: string, timeout = 8_000): Promise<void> {
  const started = performance.now()
  while (!predicate()) {
    if (performance.now() - started > timeout) throw new Error(`timed out waiting for ${label}`)
    await wait(20)
  }
}
const idColumn: ColumnMetadata = { name: 'ID', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: true }
const nameColumn: ColumnMetadata = { name: 'NAME', ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false }
const columns = [idColumn, nameColumn]
const rows: readonly (readonly CellValue[])[] = [
  [{ kind: 'int64', value: '1' }, { kind: 'text', value: 'old-a' }],
  [{ kind: 'int64', value: '2' }, { kind: 'text', value: 'old-b' }],
]
const description: ObjectDescription = {
  ref: { namespace: ['main'], name: 'items', kind: 'table' }, kind: 'table',
  columns: [{ ...idColumn, name: 'id', comment: '编号' }, { ...nameColumn, name: 'name', comment: '名称' }],
  indexes: [], foreignKeys: [], checkConstraints: [], triggers: [], rowIdentity: { kind: 'primary-key', columns: ['id'] },
}
const binding: ResultEditBinding = {
  supported: true, object: description.ref, description, requiresIdentityConfirmation: false,
  columns: [{ resultIndex: 0, resultName: 'ID', columnName: 'id' }, { resultIndex: 1, resultName: 'NAME', columnName: 'name' }],
}
const result: ResultSetInfo = {
  resultId: 'result-edit-1' as ResultSetInfo['resultId'], runId: 'run-edit-1' as ResultSetInfo['runId'], statementIndex: 0, resultIndex: 0,
  columns, scope: { connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '1', namespace: ['main'], access: 'read-write' },
  generationId: 'g1', rowCount: rows.length, byteCount: 0, hasMore: false, sourceClosed: true, sourceState: 'closed', truncated: [], createdAt: 0, expiresAt: 0, activeFetch: false,
}
const editor = { store: createStateStore({ tabs: [], activeTabId: null, detailTabs: [], activeDetailId: undefined, detailFocus: undefined, selectedConnectionId: '', hydrated: true }) }
const connections = { store: createStateStore({ connections: [], drivers: { apiVersion: 3, packs: [] } }) }
const preferences = { store: createStateStore({ prefs: { preferences: { results: { gridStyle: 'grid', zebraStripes: false, fieldAlignment: 'center' } } } }) }
const previewRequests: TableEditBatchRequest[] = []
const tableEdit = {
  resolveResult: async () => binding,
  previewBatch: async (request: TableEditBatchRequest) => {
    previewRequests.push(request)
    state.previews = previewRequests.length
    return {
      previewId: `pv-${previewRequests.length}`, digest: `digest-${previewRequests.length}`, expiresAt: 9,
      scope: result.scope, generationId: 'g1',
      statements: request.operations.map((operation) => ({ sql: `-- ${operation.kind}`, preview: `-- ${operation.kind}`, summary: operation.kind })),
    }
  },
  apply: async () => ({ applied: true, affectedRows: 1, replayed: false }),
}
const commands = { tableEdit }
const stores = {
  editor, connections, preferences, commands,
  ui: { confirm: async () => true, notify: (message: string) => { state.notices.push(message) } },
  runs: { execute: async () => { state.refreshes += 1 } },
}
const context = {
  stores,
  commands,
  contextMenu: { getTriggerProps: (_target: unknown, extra?: Record<string, unknown>) => extra ?? {} },
} as unknown as WorkbenchContextValue

const click = (selector: string): void => {
  const element = document.querySelector<HTMLElement>(selector)
  if (element === null) throw new Error(`missing ${selector}`)
  if (element instanceof HTMLButtonElement && element.disabled) throw new Error(`disabled ${selector}`)
  element.click()
}
const doubleClick = (selector: string): void => {
  const element = document.querySelector<HTMLElement>(selector)
  if (element === null) throw new Error(`missing ${selector}`)
  element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
}
const typeAndEnter = (selector: string, value: string): void => {
  const input = document.querySelector<HTMLInputElement>(selector)
  if (input === null) throw new Error(`missing input ${selector}`)
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

async function main(): Promise<void> {
  document.body.style.margin = '0'
  createRoot(document.getElementById('root')!).render(
    React.createElement(WorkbenchContext.Provider, { value: context },
      React.createElement('div', { style: { width: 900, height: 520, display: 'flex', flexDirection: 'column' } },
        React.createElement(ResultGrid, { result, rows, busy: false, fetching: false, tabKey: 'tab-1', statementSql: 'SELECT id, name FROM items ORDER BY id', onFetchMore: () => undefined, onFetchAll: async () => undefined }))),
  )
  await waitFor(() => document.querySelector<HTMLButtonElement>('[data-dc-result-add-row]')?.disabled === false, 'add-row eligibility')
  await waitFor(() => gridMenuActionsFor('tab-1') !== undefined, 'context menu actions')
  state.checks.addButtonEnabled = true
  state.checks.oldEditorButtonRemoved = document.querySelector('[data-dc-result-edit-open]') === null
    && document.querySelector('[data-dc-result-add-row]')?.textContent === '新增一行'

  // Add-row reuses the row modal, fills a table column and applies one INSERT.
  click('[data-dc-result-add-row]')
  await waitFor(() => document.querySelector('[data-dc-row-editor-mode="insert"]') !== null, 'insert modal')
  state.checks.insertModalOpened = true
  doubleClick('[data-dc-row-editor-mode="insert"] [data-dc-row-editor-field="name"] [data-dc-row-editor-value]')
  await waitFor(() => document.querySelector('[data-dc-row-editor-mode="insert"] input') !== null, 'insert input')
  typeAndEnter('[data-dc-row-editor-mode="insert"] input', 'new-row')
  await waitFor(() => document.querySelector('[data-dc-row-editor-field="name"] [data-dc-row-editor-changed]') !== null, 'insert value')
  await waitFor(() => document.querySelector<HTMLButtonElement>('[data-dc-result-row-save]')?.disabled === false, 'insert save enabled')
  click('[data-dc-result-row-save]')
  await waitFor(() => state.previews === 1 && document.querySelector('[data-dc-row-editor]') === null, 'insert saved')

  // Edit-row opens from the row/cell context-menu controller and saves only the changed field.
  const editMenu = gridMenuActionsFor('tab-1')
  if (editMenu === undefined) throw new Error('row menu actions were not bound')
  state.checks.editRowEnabled = editMenu.rowEditState(0).canEdit
  editMenu.editRow(0)
  await waitFor(() => document.querySelector('[data-dc-row-editor-mode="edit"]') !== null, 'edit modal')
  state.checks.editModalOpened = true
  state.checks.editDescriptionLoaded = document.querySelector('[data-dc-row-editor-field="NAME"] [data-dc-row-editor-description]')?.textContent === '名称'
  doubleClick('[data-dc-row-editor-mode="edit"] [data-dc-row-editor-field="NAME"] [data-dc-row-editor-value]')
  await waitFor(() => document.querySelector('[data-dc-row-editor-mode="edit"] input') !== null, 'edit input')
  typeAndEnter('[data-dc-row-editor-mode="edit"] input', 'new-a')
  await waitFor(() => document.querySelector('[data-dc-row-editor-field="NAME"] [data-dc-row-editor-changed]') !== null, 'edited cell')
  state.checks.editChanged = true
  await waitFor(() => document.querySelector<HTMLButtonElement>('[data-dc-result-row-save]')?.disabled === false, 'edit save enabled')
  click('[data-dc-result-row-save]')
  await waitFor(() => state.previews === 2 && document.querySelector('[data-dc-row-editor]') === null, 'edit saved')

  // Delete asks for confirmation before previewing or applying anything.
  const deleteMenu = gridMenuActionsFor('tab-1')
  if (deleteMenu === undefined) throw new Error('row menu actions were not bound for delete')
  state.checks.deleteRowEnabled = deleteMenu.rowEditState(1).canDelete
  deleteMenu.deleteRow(1)
  await waitFor(() => document.querySelector('[data-dc-row-delete-confirm]') !== null, 'delete confirm')
  state.checks.deleteConfirmationOpened = state.previews === 2
  click('[data-dc-confirm-ok]')
  await waitFor(() => state.previews === 3 && document.querySelector('[data-dc-row-delete-confirm]') === null, 'delete saved')
  state.checks.deleteConfirmed = true

  state.operations = {
    insert: previewRequests[0]?.operations,
    update: previewRequests[1]?.operations,
    delete: previewRequests[2]?.operations,
  }
  state.checks.refreshedEachTime = state.refreshes === 3
  state.checks.noticesExact = state.notices.length === 3
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
