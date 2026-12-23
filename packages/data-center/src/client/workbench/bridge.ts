/**
 * Workbench composition context: the store bundle plus the shell-only integrations (API, context
 * menu bindings, DSH conversation bridge). Children read their own slices from the stores with
 * `useStoreSelector`; nothing here mirrors store state into a bag of callbacks.
 */
import { createContext, useContext } from 'react'
import type { DatabaseApi } from '../generated-api.ts'
import type { WorkbenchStores } from '../store/workbenchStores.ts'
import type { ContextMenuBindingsLike } from './context-menu.ts'
import type { AiIntegration } from './ai-integration.ts'
import type { ResultViewRegistry } from './resultViewRegistry.ts'
import type { WorkbenchCommands } from '../commands/index.ts'

export type { DetailTab, DetailFocus, PlanView, ResultOverlay, ResultView, RunScopeMode, RunView, WorkbenchMode } from './view-model.ts'

export interface WorkbenchContextValue {
  readonly api: DatabaseApi
  readonly stores: WorkbenchStores
  readonly contextMenu: ContextMenuBindingsLike
  readonly ai: AiIntegration
  /** Result-view contributions owned by this mounted workbench; no module-level registry. */
  readonly resultViews: ResultViewRegistry
  /** Command layer: views dispatch these; mutating Remote calls live only in commands. */
  readonly commands: WorkbenchCommands
}

export const WorkbenchContext = createContext<WorkbenchContextValue | null>(null)

export function useWorkbench(): WorkbenchContextValue {
  const value = useContext(WorkbenchContext)
  if (value === null) throw new Error('Database workbench context is not mounted.')
  return value
}
