/**
 * Client command layer (F3): the single writer for every write flow and the only client code that
 * calls mutating Remote methods. Views receive `commands` through `WorkbenchContext`, dispatch to
 * it, and render the resulting store/local state. Commands coordinate cross-store updates.
 */
import type { DatabaseApi } from '../generated-api.ts'
import type { UiStore } from '../store/uiStore.ts'
import { createBindingCommands, type BindingCommands } from './bindings.ts'
import { createCatalogCommands, type CatalogCommands } from './catalog.ts'
import { createConnectionCommands, type ConnectionCommands } from './connections.ts'
import { createHistoryCommands, type HistoryCommands } from './history.ts'
import { createTableEditCommands, type TableEditCommands } from './table-edit.ts'

export type { BindingCommands } from './bindings.ts'
export type { CatalogCommands } from './catalog.ts'
export type { ConnectionCommands } from './connections.ts'
export type { HistoryCommands } from './history.ts'
export type { TableEditCommands, TableRowsRequest } from './table-edit.ts'

export interface WorkbenchCommands {
  readonly connections: ConnectionCommands
  readonly tableEdit: TableEditCommands
  readonly catalog: CatalogCommands
  readonly bindings: BindingCommands
  readonly history: HistoryCommands
}

export interface WorkbenchCommandDeps {
  readonly api: DatabaseApi
  readonly ui: Pick<UiStore, 'notify'>
  readonly reloadConnections: () => Promise<void>
  readonly selectConnection: (connectionId: string) => void
}

export function createWorkbenchCommands(deps: WorkbenchCommandDeps): WorkbenchCommands {
  return {
    connections: createConnectionCommands({ api: deps.api, ui: deps.ui, reloadConnections: deps.reloadConnections, selectConnection: deps.selectConnection }),
    tableEdit: createTableEditCommands({ api: deps.api }),
    catalog: createCatalogCommands({ api: deps.api }),
    bindings: createBindingCommands({ api: deps.api }),
    history: createHistoryCommands({ api: deps.api }),
  }
}
