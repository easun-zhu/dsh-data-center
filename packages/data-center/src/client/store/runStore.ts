/**
 * Query runs per SQL tab. Each tab owns one run slot: `execute` replaces it, and the stream
 * consumer only ever patches the run whose `runId` it was started for. The AbortController
 * registry deletes a controller only when it is still the registered one, so an older stream's
 * `finally` can never clear the controller of a newer same-tab run. Pages live in the result
 * store and are tagged with the owning `runId`, so ghost pages from a previous run are dropped.
 */
import type { DriverErrorKind } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionView, DriverCatalogView, DriverErrorDetails, EditorTabRecord, ExplainResult, RunEvent, RunState, StatementSummary, TargetRequest, TargetSnapshot } from '../../shared/types.ts'
import { FEATURE_SLICES, type CoreFeatureId } from '../../shared/features.ts'
import { toUiError, type UiError } from '../api.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import { featureReason, isSupported, manifestFor, missingRequiredNamespace } from '../workbench/helpers.ts'
import { appendLog, emptyLog, logFindLast } from '../workbench/event-log.ts'
import { sqlToRun } from '../workbench/sql.ts'
import { executeDisabledReason, targetBinding } from '../workbench/target-binding.ts'
import { isLiveState, isRunLive, type PlanView, type RunScopeMode, type RunTerminalEvent, type RunView } from '../workbench/view-model.ts'
import type { EditorStore } from './editorStore.ts'
import type { ResultStore } from './resultStore.ts'
import { createStateStore, withoutKey, type StateStore } from './store.ts'
import { filterBeginOptions, transactionLimitsOf, type TransactionStore } from './transactionStore.ts'
import type { UiStore } from './uiStore.ts'

export const STOP_ON_ERROR_STORAGE_KEY = 'dsh.data-center.run.stopOnError'

export interface StopOnErrorStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function browserStopOnErrorStorage(): StopOnErrorStorage | undefined {
  return typeof localStorage === 'undefined' ? undefined : localStorage
}

/** The manual-run option is true (stop at the first failure) unless the user opted into continuing. */
export function readStopOnErrorPreference(storage: StopOnErrorStorage | undefined = browserStopOnErrorStorage()): boolean {
  try { return storage?.getItem(STOP_ON_ERROR_STORAGE_KEY) !== 'false' } catch { return true }
}

export function writeStopOnErrorPreference(stopOnError: boolean, storage: StopOnErrorStorage | undefined = browserStopOnErrorStorage()): void {
  try { storage?.setItem(STOP_ON_ERROR_STORAGE_KEY, stopOnError ? 'true' : 'false') } catch { /* unavailable storage: the in-memory setting still applies */ }
}

export interface RunStoreState {
  readonly runs: Readonly<Record<string, RunView>>
  /** Accepted execute requests from the click until their terminal result pages are loaded. */
  readonly busy: Readonly<Record<string, true>>
  /** Click time of each busy tab, used for the live elapsed label before a RunView exists. */
  readonly busySince: Readonly<Record<string, number>>
  /** Per-tab errors: gate refusals, connection failures, stream failures. */
  readonly errors: Readonly<Record<string, UiError>>
  readonly plans: Readonly<Record<string, PlanView>>
  /** Bumped after every settled stream so the history overlay refreshes. */
  readonly historyTick: number
  /** Manual-run stop-on-error preference (default true); persisted in local storage. */
  readonly stopOnError: boolean
}

export interface RunOptions { readonly fetchSize?: number; readonly maxRows?: number; readonly maxMb?: number; readonly stopOnError?: boolean }

export interface RunStoreDependencies {
  readonly api: Pick<DatabaseApi, 'startRun' | 'watchRun' | 'runStatus' | 'cancelRun' | 'explain'>
  readonly editor: Pick<EditorStore, 'tabOf' | 'selectionOf' | 'openSqlInTab'>
  readonly drivers: () => DriverCatalogView
  readonly connections: () => readonly ConnectionView[]
  readonly connect: (connectionId: string, expectedRevision?: number) => Promise<boolean>
  readonly snapshotOf: (target: TargetRequest | undefined) => TargetSnapshot | undefined
  readonly results: Pick<ResultStore, 'register' | 'loadRun' | 'releaseRun'>
  readonly transactions: Pick<TransactionStore, 'ensureManualTransaction' | 'beginOptionsFor'>
  readonly runOptions: () => RunOptions
  /** Override the local-storage backed run-option store (tests / hosts without DOM storage). */
  readonly stopOnErrorStorage?: StopOnErrorStorage
  readonly ui: Pick<UiStore, 'notify' | 'dismissNotice' | 'setOverlay'> & { readonly dismissOperation?: UiStore['dismissOperation'] }
  /** After every settled stream (finished, failed or aborted), with the tab it ran for: the composer reloads transactions and re-reads the target snapshot (a DDL run may have bumped the catalog epoch). */
  readonly onSettled?: (tabId: string) => void
}

export interface RunStore {
  readonly store: StateStore<RunStoreState>
  execute(tabId: string, scope?: RunScopeMode, sqlOverride?: string): Promise<void>
  /** Same as execute, but resolves with the settled run after its terminal result pages load (or are released). */
  executeAndWait(tabId: string, scope?: RunScopeMode, sqlOverride?: string): Promise<RunView | undefined>
  cancel(tabId: string): Promise<void>
  /**
   * Estimated plan by default (`analyze = false`, nothing executes). `analyze = true` runs a read
   * for runtime statistics and needs `planner.analyze` as well as a read-only statement.
   */
  explain(tabId: string, analyze?: boolean): Promise<void>
  /** Drops the tab's run, plan and error (releasing Host results); the stream keeps running only if it was live. */
  clear(tabId: string): void
  /** The plan tab's close: drops only the tab's plan; its run and results stay. */
  clearPlan(tabId: string): void
  /** Closing a tab: aborts its stream and releases everything the run owned. */
  dropTab(tabId: string): void
  /** Changes the manual-run stop-on-error option and remembers it for the next page load. */
  setStopOnError(stopOnError: boolean): void
  setTabError(tabId: string, error: UiError | undefined): void
  /** Opens the history entry in a new tab bound to its connection and runs the whole text. */
  rerun(connectionId: string, sql: string): void
  runOf(tabId: string): RunView | undefined
  hasLiveRun(tabId: string): boolean
  /** True from an accepted execute click until the terminal result pages finish loading. */
  isBusy(tabId: string): boolean
}

export const NO_TARGET: UiError = { code: 'client/no-target', message: '请先给这个 SQL 标签绑定连接目标。' }
export const CONNECTION_FAILED: UiError = { code: 'client/connection-failed', message: '无法建立数据库连接；请查看连接列表里的状态与错误，修正后重试。' }
const noTargetError = (): UiError => ({ ...NO_TARGET, message: t('请先给这个 SQL 标签绑定连接目标。') })
const connectionFailedError = (): UiError => ({ ...CONNECTION_FAILED, message: t('无法建立数据库连接；请查看连接列表里的状态与错误，修正后重试。') })

/** A run failure as the tab's error: the classification, vendor code, SQLSTATE and server facts stay structured for the error card. */
export function failureUi(failure: {
  readonly code: string; readonly message: string; readonly kind?: DriverErrorKind; readonly driverCode?: string; readonly sqlState?: string
  readonly details?: DriverErrorDetails; readonly traceId?: string
} | undefined): UiError | undefined {
  if (failure === undefined) return undefined
  return {
    code: failure.code,
    message: failure.message,
    ...(failure.kind === undefined ? {} : { kind: failure.kind }),
    ...(failure.driverCode === undefined ? {} : { driverCode: failure.driverCode }),
    ...(failure.sqlState === undefined ? {} : { sqlState: failure.sqlState }),
    ...(failure.details === undefined ? {} : { details: failure.details }),
    ...(failure.traceId === undefined ? {} : { traceId: failure.traceId }),
  }
}

function validMinSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/** A resync failure (possibly wrapped in `cause`) and the oldest sequence still retained by the Host. */
function resyncFailure(error: unknown): { readonly minSeq?: number } | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth += 1) {
    const record = current as { code?: unknown; details?: unknown; cause?: unknown }
    if (typeof record.code === 'string' && record.code.endsWith('events-resync-required')) {
      const details = record.details
      const minSeq = details !== null && typeof details === 'object' ? (details as { minSeq?: unknown }).minSeq : undefined
      return validMinSeq(minSeq) ? { minSeq } : {}
    }
    current = record.cause
  }
  return undefined
}

/** Bound consecutive resync recoveries without at least one delivered event; a healthy journal only makes progress. */
const MAX_RESYNC_RECOVERIES = 8

function planSummary(result: ExplainResult): string | undefined {
  const summary = result.summary
  if (summary === undefined) return undefined
  const parts: string[] = []
  if (summary.totalCost !== undefined) parts.push(t('成本 {cost}', { cost: summary.totalCost }))
  if (summary.estimatedRows !== undefined) parts.push(t('估计行 {rows}', { rows: summary.estimatedRows }))
  if (summary.actualRows !== undefined) parts.push(t('实际行 {rows}', { rows: summary.actualRows }))
  if (summary.actualTimeMs !== undefined) parts.push(`${summary.actualTimeMs} ms`)
  return parts.length === 0 ? summary.text : `${parts.join(' · ')}\n${summary.text}`
}

/** Applies one stream event to the run it belongs to; `undefined` when the run was replaced. */
export function applyRunEvent(run: RunView, event: RunEvent): RunView {
  const failure = event.type === 'run/terminal' || event.type === 'statement/failed' ? failureUi(event.error) : undefined
  const state: RunState = event.type === 'run/terminal' ? event.state : event.type === 'run/stopping' ? 'stopping' : run.state
  return {
    ...run,
    state,
    log: appendLog(run.log, event),
    terminal: event.type === 'run/terminal' ? event : run.terminal,
    error: failure ?? run.error,
  }
}

export function terminalOf(run: RunView): RunTerminalEvent | undefined {
  return run.terminal ?? logFindLast(run.log, (event) => event.type === 'run/terminal') as RunTerminalEvent | undefined
}

export function statementsOf(run: RunView | undefined): readonly StatementSummary[] {
  if (run === undefined) return []
  const terminal = terminalOf(run)
  return terminal !== undefined ? terminal.statements : run.snapshot?.statements ?? []
}

export function createRunStore(deps: RunStoreDependencies): RunStore {
  const state = createStateStore<RunStoreState>({ runs: {}, busy: {}, busySince: {}, errors: {}, plans: {}, historyTick: 0, stopOnError: readStopOnErrorPreference(deps.stopOnErrorStorage) })
  const controllers = new Map<string, AbortController>()
  // A tab can be dropped while startRun is in flight. The token keeps that stale attempt from
  // publishing a run or clearing the lock of anything that starts afterwards.
  const executionTokens = new Map<string, symbol>()

  const beginBusy = (tabId: string): symbol => {
    const token = Symbol(tabId)
    executionTokens.set(tabId, token)
    state.update((current) => current.busy[tabId] === true ? current : { ...current, busy: { ...current.busy, [tabId]: true }, busySince: { ...current.busySince, [tabId]: Date.now() } })
    return token
  }
  const ownsExecution = (tabId: string, token: symbol): boolean => executionTokens.get(tabId) === token
  const releaseBusy = (tabId: string, token: symbol): void => {
    if (!ownsExecution(tabId, token)) return
    executionTokens.delete(tabId)
    state.update((current) => current.busy[tabId] === true ? { ...current, busy: withoutKey(current.busy, tabId), busySince: withoutKey(current.busySince, tabId) } : current)
  }

  const setTabError = (tabId: string, error: UiError | undefined): void => {
    state.update((current) => {
      const next = { ...current.errors }
      if (error === undefined) delete next[tabId]; else next[tabId] = error
      return { ...current, errors: next }
    })
  }
  const patch = (tabId: string, runId: string, reducer: (run: RunView) => RunView): void => {
    state.update((current) => {
      const run = current.runs[tabId]
      if (run === undefined || run.runId !== runId) return current
      return { ...current, runs: { ...current.runs, [tabId]: reducer(run) } }
    })
  }
  const profileOf = (tab: EditorTabRecord) => {
    const connection = deps.connections().find((candidate) => candidate.id === tab.targetRef?.connectionId)
    return connection === undefined ? undefined : manifestFor(deps.drivers(), connection.driverId, connection.productId)?.authoring
  }
  /** The shared gate: dead target, running tab or missing capability → a disabled reason, never an "enabled, error on click" state. */
  const gateReason = (tab: EditorTabRecord, feature: CoreFeatureId, options: { readonly requireSnapshot: boolean }): string | undefined => {
    const snapshot = deps.snapshotOf(tab.targetRef)

    const connection = deps.connections().find((candidate) => candidate.id === tab.targetRef?.connectionId)
    const manifest = connection === undefined ? undefined : manifestFor(deps.drivers(), connection.driverId, connection.productId)
    const capability = snapshot === undefined
      ? (options.requireSnapshot ? { supported: false, reason: t('等待能力探测…') } : { supported: true })
      : { supported: isSupported(snapshot.capabilities, feature), reason: featureReason(snapshot.capabilities.features[feature]) }
    return executeDisabledReason(tab, targetBinding(tab.targetRef, deps.connections()), {
      running: state.get().busy[tab.id] === true || isRunLive(state.get().runs[tab.id]),
      queryBlocked: snapshot !== undefined && !isSupported(snapshot.capabilities, FEATURE_SLICES.query.execute),
      queryReason: featureReason(snapshot?.capabilities.features[FEATURE_SLICES.query.execute]),
      namespaceMissing: missingRequiredNamespace(tab.targetRef, connection, manifest),
    }, capability)
  }
  const refuse = (tabId: string, reason: string): void => { setTabError(tabId, { code: 'client/gated', message: reason }) }

  const consumeRun = async (tabId: string, runId: RunView['runId'], controller: AbortController, executionToken: symbol): Promise<void> => {
    let cursor = 0
    let terminal: RunTerminalEvent | undefined
    let recoveries = 0
    const loadResults = async (resultIds: readonly string[]): Promise<void> => {
      const outcome = await deps.results.loadRun(runId, resultIds)
      if (outcome.error !== undefined) setTabError(tabId, outcome.error)
    }
    try {
      while (!controller.signal.aborted) {
        try {
          for await (const event of deps.api.watchRun(runId, cursor, controller.signal)) {
            recoveries = 0
            cursor = Math.max(cursor, event.seq)
            if (event.type === 'result/created') deps.results.register(runId, event.resultId)
            patch(tabId, runId, (run) => applyRunEvent(run, event))
            if (event.type === 'run/terminal') { terminal = event; break }
          }
        } catch (cause) {
          if (controller.signal.aborted) return
          const resync = resyncFailure(cause)
          if (resync === undefined) { setTabError(tabId, toUiError(cause)); return }
          let minSeq = resync.minSeq
          try {
            // The snapshot is authoritative after a gap; its minSeq is the fallback when details are absent.
            const latest = await deps.api.runStatus(runId, 0)
            patch(tabId, runId, (run) => ({ ...run, snapshot: latest.run, state: latest.run.state, error: failureUi(latest.run.terminal?.error) ?? run.error }))
            if (minSeq === undefined && validMinSeq(latest.minSeq)) minSeq = latest.minSeq
            await loadResults(latest.run.resultIds)
          } catch (inner) {
            if (controller.signal.aborted) return
            // Details.minSeq is enough to keep following; only a failure we cannot recover from is user-visible.
            if (minSeq === undefined) setTabError(tabId, toUiError(inner))
          }
          if (controller.signal.aborted) return
          const next = minSeq === undefined ? undefined : minSeq - 1
          if (next === undefined || next <= cursor || recoveries >= MAX_RESYNC_RECOVERIES) return
          cursor = next
          recoveries += 1
          continue
        }
        if (terminal !== undefined) break
        if (controller.signal.aborted) return
        // The stream ended without a terminal event (detach, expiry): trust the Host's snapshot.
        const status = await deps.api.runStatus(runId, cursor)
        patch(tabId, runId, (run) => ({ ...run, snapshot: status.run, state: status.run.state, error: failureUi(status.run.terminal?.error) ?? run.error }))
        if (status.resyncRequired && validMinSeq(status.minSeq)) {
          const next = status.minSeq - 1
          if (next > cursor && recoveries < MAX_RESYNC_RECOVERIES) {
            cursor = next
            recoveries += 1
            continue
          }
        }
        if (!isLiveState(status.run.state)) await loadResults(status.run.resultIds)
        break
      }
      if (terminal !== undefined) await loadResults(terminal.resultIds)
    } catch (cause) {
      if (!controller.signal.aborted) setTabError(tabId, toUiError(cause))
    } finally {
      // Same-tab re-run guard: a newer run registered its own controller; only the owner clears the slot.
      if (controllers.get(tabId) === controller) controllers.delete(tabId)
      releaseBusy(tabId, executionToken)
      state.update((current) => ({ ...current, historyTick: current.historyTick + 1 }))
      deps.onSettled?.(tabId)
    }
  }

  const connectTarget = async (tabId: string, target: TargetRequest, stillCurrent: () => boolean = () => true): Promise<boolean> => {
    if (await deps.connect(target.connectionId, target.expectedRevision)) return true
    if (stillCurrent()) setTabError(tabId, connectionFailedError())
    return false
  }

  const launch = async (tabId: string, scope: RunScopeMode, sqlOverride: string | undefined, waitForSettlement: boolean): Promise<void> => {
      // Double-click and keyboard-repeat guard. The busy flag is written before the first await, so
      // two calls from the same click burst cannot both reach connect/startRun.
      if (state.get().busy[tabId] === true) return
      const tab = deps.editor.tabOf(tabId)
      if (tab === undefined || tab.targetRef === undefined) { if (tab !== undefined) setTabError(tabId, noTargetError()); return }
      // Like the old toolbar: a run is blocked only once the snapshot says the target cannot execute.
      const reason = gateReason(tab, FEATURE_SLICES.query.execute, { requireSnapshot: false })
      if (reason !== undefined) { refuse(tabId, reason); return }
      const sql = sqlOverride ?? sqlToRun(tab.text, deps.editor.selectionOf(tabId), profileOf(tab), scope)
      if (sql.trim() === '') return
      const executionToken = beginBusy(tabId)
      let streamOwnsLock = false
      try {
        setTabError(tabId, undefined)
        deps.ui.dismissNotice()
        deps.ui.dismissOperation?.()
        deps.ui.setOverlay(undefined)
        const target = tab.targetRef
        if (!(await connectTarget(tabId, target, () => ownsExecution(tabId, executionToken)))) return
        if (!ownsExecution(tabId, executionToken) || deps.editor.tabOf(tabId)?.targetRef !== target) return
        const previous = state.get().runs[tabId]
        if (previous !== undefined) deps.results.releaseRun(previous.runId)
        const requestedBeginOptions = deps.transactions.beginOptionsFor(tabId)
        const targetSnapshot = deps.snapshotOf(target)
        const transaction = await deps.transactions.ensureManualTransaction(tabId, target, tab.title,
          targetSnapshot === undefined ? requestedBeginOptions : filterBeginOptions(requestedBeginOptions, transactionLimitsOf(targetSnapshot.capabilities.features[FEATURE_SLICES.transaction.managed])))
        if (!ownsExecution(tabId, executionToken) || deps.editor.tabOf(tabId)?.targetRef !== target) return
        const options = deps.runOptions()
        const stopOnError = options.stopOnError ?? state.get().stopOnError
        const started = await deps.api.startRun({
          target, sql, ...(transaction === undefined ? {} : { transactionId: transaction.id }),
          ...(options.fetchSize === undefined ? {} : { fetchSize: options.fetchSize }),
          ...(options.maxRows === undefined ? {} : { maxRows: options.maxRows }),
          ...(options.maxMb === undefined ? {} : { maxMb: options.maxMb }),
          ...(stopOnError === false ? { stopOnError: false } : {}),
        })
        if (!ownsExecution(tabId, executionToken)) {
          // The tab was closed while startRun was in flight: stop the orphan and release any result it made.
          void deps.api.cancelRun(started.runId).catch(() => undefined)
          deps.results.releaseRun(started.runId)
          return
        }
        const controller = new AbortController()
        controllers.get(tabId)?.abort()
        controllers.set(tabId, controller)
        state.update((current) => ({
          ...current, plans: withoutKey(current.plans, tabId),
          runs: { ...current.runs, [tabId]: { runId: started.runId, state: started.state, startedAt: current.busySince[tabId] ?? Date.now(), log: emptyLog<RunEvent>(), terminal: undefined } },
        }))
        streamOwnsLock = true
        const consumption = consumeRun(tabId, started.runId, controller, executionToken)
        if (waitForSettlement) await consumption
      } catch (cause) { if (ownsExecution(tabId, executionToken)) setTabError(tabId, toUiError(cause)) }
      finally { if (!streamOwnsLock) releaseBusy(tabId, executionToken) }
  }

  const cancel = async (tabId: string): Promise<void> => {
      const run = state.get().runs[tabId]
      if (run === undefined) return
      try {
        const result = await deps.api.cancelRun(run.runId)
        patch(tabId, run.runId, (value) => ({ ...value, state: result.state }))
      } catch (cause) { setTabError(tabId, toUiError(cause)) }
  }

  const explain = async (tabId: string, analyze = false): Promise<void> => {
    const tab = deps.editor.tabOf(tabId)
    if (tab === undefined || tab.targetRef === undefined) { if (tab !== undefined) setTabError(tabId, noTargetError()); return }
    const feature = analyze ? FEATURE_SLICES.planner.analyze : FEATURE_SLICES.planner.estimated
      // Plans wait for the capability probe: an unprobed target is not an "enabled, error on click" target.
      const reason = gateReason(tab, feature, { requireSnapshot: true })
      if (reason !== undefined) { refuse(tabId, reason); return }
      const sql = sqlToRun(tab.text, deps.editor.selectionOf(tabId), profileOf(tab))
      if (sql.trim() === '') return
      setTabError(tabId, undefined)
      const target = tab.targetRef
      if (!(await connectTarget(tabId, target))) return
      try {
        const result = await deps.api.explain({ target, sql, analyze })
        const summary = planSummary(result)
        state.update((current) => ({
          ...current,
          plans: { ...current.plans, [tabId]: { text: result.text, analyze, ...(summary === undefined ? {} : { summary }), ...(result.tree === undefined ? {} : { tree: result.tree }), at: Date.now(), ...(result.raw === undefined ? {} : { raw: result.raw }) } },
        }))
        deps.ui.setOverlay(undefined)
      } catch (cause) { setTabError(tabId, toUiError(cause)) }
  }

  const clear = (tabId: string): void => {
    const run = state.get().runs[tabId]
    if (run !== undefined) deps.results.releaseRun(run.runId)
    state.update((current) => ({ ...current, runs: withoutKey(current.runs, tabId), plans: withoutKey(current.plans, tabId), errors: withoutKey(current.errors, tabId) }))
  }

  const clearPlan = (tabId: string): void => {
    state.update((current) => (current.plans[tabId] === undefined ? current : { ...current, plans: withoutKey(current.plans, tabId) }))
  }

  const dropTab = (tabId: string): void => {
      controllers.get(tabId)?.abort()
      controllers.delete(tabId)
      executionTokens.delete(tabId)
      const run = state.get().runs[tabId]
      if (run !== undefined) deps.results.releaseRun(run.runId)
      state.update((current) => ({ ...current, runs: withoutKey(current.runs, tabId), busy: withoutKey(current.busy, tabId), busySince: withoutKey(current.busySince, tabId), plans: withoutKey(current.plans, tabId), errors: withoutKey(current.errors, tabId) }))
  }

  const rerun = (connectionId: string, sql: string): void => {
      if (!deps.connections().some((connection) => connection.id === connectionId)) { deps.ui.notify(t('这条历史所属的连接已经不存在。'), { sticky: true }); return }
    void launch(deps.editor.openSqlInTab(sql, undefined, connectionId), 'all', undefined, false)
  }

  const setStopOnError = (stopOnError: boolean): void => {
    const changed = state.update((current) => (current.stopOnError === stopOnError ? current : { ...current, stopOnError }))
    if (changed) writeStopOnErrorPreference(stopOnError, deps.stopOnErrorStorage)
  }

  return {
    store: state,
    setTabError,
    runOf: (tabId) => state.get().runs[tabId],
    hasLiveRun: (tabId) => isRunLive(state.get().runs[tabId]),
    isBusy: (tabId) => state.get().busy[tabId] === true,
    execute: (tabId, scope = 'current', sqlOverride) => launch(tabId, scope, sqlOverride, false),
    executeAndWait: async (tabId, scope = 'current', sqlOverride) => {
      await launch(tabId, scope, sqlOverride, true)
      return state.get().runs[tabId]
    },
    cancel,
    explain,
    clear, clearPlan,
    dropTab,
    rerun,
    setStopOnError,
  }
}
