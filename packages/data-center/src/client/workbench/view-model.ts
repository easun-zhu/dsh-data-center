/** View-model shapes shared by the stores and the workbench components. Pure types plus one accessor. */
import type { CellValue, ObjectInfo, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import type { ResultSetInfo, RunEvent, RunId, RunSnapshot, RunState } from '../../shared/types.ts'
import type { UiError } from '../api.ts'
import { logToArray, type EventLog } from './event-log.ts'

export type WorkbenchMode = 'workbench' | 'settings'
export type RunScopeMode = 'current' | 'all'
export type ResultOverlay = 'history' | 'tasks' | undefined
export type RunTerminalEvent = Extract<RunEvent, { type: 'run/terminal' }>

export interface ResultView {
  readonly info: ResultSetInfo
  readonly rows: readonly (readonly CellValue[])[]
  /** Last page / continuation failure for this result; the pane shows it above the grid. */
  readonly error?: UiError
}

/** One SQL tab's current run. Events live in a chunked log; `terminal` is kept for direct access. */
export interface RunView {
  readonly runId: RunId
  state: RunState
  readonly log: EventLog<RunEvent>
  readonly terminal: RunTerminalEvent | undefined
  error?: UiError
  snapshot?: RunSnapshot
}

export interface PlanView {
  readonly text: string
  readonly summary?: string
  readonly tree?: PlanTree
  readonly analyze: boolean
  readonly at: number
  readonly raw?: unknown
}

export interface DetailTab {
  readonly id: string
  readonly connectionId: string
  readonly title: string
}
export interface DetailFocus {
  readonly connectionId: string
  readonly namespace: string
  readonly object: ObjectInfo
  readonly section: 'columns' | 'data'
  readonly nonce: number
}

export function runEvents(run: RunView): readonly RunEvent[] {
  return logToArray(run.log)
}

export function isRunLive(run: RunView | undefined): run is RunView {
  return run !== undefined && isLiveState(run.state)
}

export function isLiveState(state: RunState | undefined): boolean {
  return state === 'queued' || state === 'running' || state === 'stopping'
}
