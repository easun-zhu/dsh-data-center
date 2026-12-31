/** View-model shapes shared by the stores and the workbench components. Pure types plus one accessor. */
import type { CellValue, ObjectInfo, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import type { ObservedDiagnostic, ResultSetInfo, RunEvent, RunId, RunSnapshot, RunState, TaskStatusView } from '../../shared/types.ts'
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
  /**
   * Server messages raised while this result's continuation pages were fetched (Host event
   * identity on each); the result tab shows them inline next to the statement's own messages.
   */
  readonly diagnostics?: readonly ObservedDiagnostic[]
}

/** One SQL tab's current run. Events live in a chunked log; `terminal` is kept for direct access. */
export interface RunView {
  readonly runId: RunId
  state: RunState
  /** Client wall-clock start, including connection/setup before the Host emits `run/started`. */
  readonly startedAt?: number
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

/** Warning log lines of one task's event log: what the task card's ⚠ badge counts (0 without a log). */
export function taskWarningCount(status: TaskStatusView | undefined): number {
  return status?.events.filter((event) => event.type === 'task/log' && event.level === 'warn').length ?? 0
}
