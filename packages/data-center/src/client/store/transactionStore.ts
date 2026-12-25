/**
 * Managed transactions: the Host's list (sequence-guarded reload, so a late poll never overrides a
 * newer commit result), per-tab manual-commit mode with the options the next BEGIN of that tab
 * uses (isolation level, read-only), commit / rollback and savepoints. Failures are reported on
 * the owning tab through `onError` (the run store owns per-tab errors) and the list is re-read
 * after every settle so the UI never keeps a transaction the Host already disposed. The Host's
 * journal is followed for the changes a user must notice: an aborted transaction block and a
 * statement that committed implicitly (DDL) and thereby ended the transaction.
 */
import type { IsolationLevel, TargetRequest, TransactionView } from '../../shared/types.ts'
import type { FeatureState } from '@dsh-data-center/driver-sdk/wire'
import { toUiError, type UiError } from '../api.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import { createStateStore, retainArray, Sequence, withoutKey, type StateStore } from './store.ts'
import type { UiStore } from './uiStore.ts'

export interface TransactionState {
  readonly transactions: readonly TransactionView[]
  /** Tabs in manual-commit mode: the next run opens a managed transaction. */
  readonly manualTabs: Readonly<Record<string, boolean>>
  /** Per tab: the isolation level / read-only request the next BEGIN of that tab sends (manual mode). */
  readonly beginOptions: Readonly<Record<string, TransactionBeginOptions>>
}

export interface TransactionStoreDependencies {
  readonly api: Pick<DatabaseApi, 'beginTransaction' | 'savepointTransaction' | 'rollbackToSavepoint' | 'commitTransaction' | 'rollbackTransaction' | 'listTransactions' | 'watchTransactions'>
  readonly ui: Pick<UiStore, 'notify'> & Partial<Pick<UiStore, 'notifyError'>>
  readonly onError: (tabId: string, error: UiError) => void
}

/** How the next transaction of a tab is opened; the product's limits decide what it accepts. */
export interface TransactionBeginOptions {
  readonly isolation?: IsolationLevel
  readonly readOnly?: boolean
}

export interface BeginForTab { readonly target: TargetRequest; readonly label?: string }

/** The Host validates the name too; checking here keeps the message in front of the user without a round trip. */
const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/**
 * `toUiError` keeps `details`, but a transport may wrap the DatabaseClientError as a `cause`.
 * Read the resync position structurally from either shape instead of depending on one wrapper.
 */
function resyncMinSeq(error: unknown): number | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth += 1) {
    const record = current as { code?: unknown; details?: unknown; cause?: unknown }
    if (record.code === 'database/events-resync-required' && record.details !== null && typeof record.details === 'object') {
      const minSeq = (record.details as { minSeq?: unknown }).minSeq
      if (typeof minSeq === 'number' && Number.isSafeInteger(minSeq) && minSeq >= 1) return minSeq
    }
    current = record.cause
  }
  return undefined
}

function backoff(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

export interface TransactionStore {
  readonly store: StateStore<TransactionState>
  reload(): Promise<void>
  activeForTab(tabId: string): TransactionView | undefined
  isManual(tabId: string): boolean
  toggleManual(tabId: string): void
  /** Remembers how the tab's next manual transaction is opened; only the fields present are changed, `undefined` values mean "server default". */
  setBeginOptions(tabId: string, options: TransactionBeginOptions): void
  beginOptionsFor(tabId: string): TransactionBeginOptions | undefined
  /** In manual mode without an active transaction, opens one for the tab before a run; `options` asks for an isolation level / read-only begin. */
  ensureManualTransaction(tabId: string, target: TargetRequest, title: string, options?: TransactionBeginOptions): Promise<TransactionView | undefined>
  commit(tabId: string): Promise<boolean>
  rollback(tabId: string): Promise<boolean>
  /** SAVEPOINT inside the tab's transaction (products whose limits say `savepoints`). */
  savepoint(tabId: string, name: string): Promise<boolean>
  /** ROLLBACK TO a savepoint of the tab's transaction; savepoints after it are dropped. */
  rollbackTo(tabId: string, name: string): Promise<boolean>
  /** Drops the tab's manual flag (closed tab); its transaction, if any, was settled by the close flow. */
  forgetTab(tabId: string): void
  /** Follows the Host's transaction journal (settled, lost, idle rollback) until `signal` aborts. */
  watch(signal: AbortSignal): Promise<void>
}

export function selectActiveForTab(transactions: readonly TransactionView[], tabId: string | undefined): TransactionView | undefined {
  if (tabId === undefined) return undefined
  return transactions.find((candidate) => candidate.owner.kind === 'tab' && candidate.owner.id === tabId && candidate.state === 'active')
}

/** `limits` of a supported `transaction.managed` feature, or `undefined` when the driver declared none (or nothing usable). */
export interface TransactionLimits { readonly isolations: readonly IsolationLevel[]; readonly savepoints: boolean; readonly readOnlyBegin: boolean }
const ISOLATIONS: readonly string[] = ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable', 'snapshot']
export function transactionLimitsOf(feature: FeatureState | undefined): TransactionLimits | undefined {
  if (feature === undefined || feature.state !== 'supported' || feature.limits === null || typeof feature.limits !== 'object' || Array.isArray(feature.limits)) return undefined
  const limits = feature.limits as { isolations?: unknown; savepoints?: unknown; readOnlyBegin?: unknown }
  if (!Array.isArray(limits.isolations) || typeof limits.savepoints !== 'boolean' || typeof limits.readOnlyBegin !== 'boolean') return undefined
  return { isolations: limits.isolations.filter((level): level is IsolationLevel => typeof level === 'string' && ISOLATIONS.includes(level)), savepoints: limits.savepoints, readOnlyBegin: limits.readOnlyBegin }
}

export function isolationLabel(level: IsolationLevel | string): string {
  switch (level) {
    case 'read-uncommitted': return t('读未提交')
    case 'read-committed': return t('读已提交')
    case 'repeatable-read': return t('可重复读')
    case 'serializable': return t('串行化')
    case 'snapshot': return t('快照')
    default: return level
  }
}

/**
 * Keep only the BEGIN options the current target's `transaction.managed` limits accept. After a
 * tab rebinds to another connection the old selection must not be sent blindly (the Host would
 * reject the whole transaction) or start an option the new UI cannot show.
 */
export function filterBeginOptions(options: TransactionBeginOptions | undefined, limits: TransactionLimits | undefined): TransactionBeginOptions | undefined {
  if (options === undefined) return undefined
  const isolation = options.isolation !== undefined && limits?.isolations.includes(options.isolation) === true ? options.isolation : undefined
  const readOnly = options.readOnly === true && limits?.readOnlyBegin === true ? true : undefined
  return isolation === undefined && readOnly === undefined ? undefined : {
    ...(isolation === undefined ? {} : { isolation }),
    ...(readOnly === undefined ? {} : { readOnly }),
  }
}

export function createTransactionStore(deps: TransactionStoreDependencies): TransactionStore {
  const state = createStateStore<TransactionState>({ transactions: [], manualTabs: {}, beginOptions: {} })
  const sequence = new Sequence()
  const activeForTab = (tabId: string): TransactionView | undefined => selectActiveForTab(state.get().transactions, tabId)
  const upsert = (transaction: TransactionView): void => {
    state.update((current) => ({ ...current, transactions: [transaction, ...current.transactions.filter((candidate) => candidate.id !== transaction.id)] }))
  }
  const reload = async (): Promise<void> => {
    const token = sequence.begin('list')
    try {
      const items = await deps.api.listTransactions()
      if (sequence.isCurrent('list', token)) state.update((current) => ({ ...current, transactions: retainArray(current.transactions, items) }))
    } catch (cause) {
      if (sequence.isCurrent('list', token)) {
        const error = toUiError(cause)
        const message = t('事务对账失败：{message}', { message: error.message })
        if (deps.ui.notifyError !== undefined) deps.ui.notifyError({ ...error, message }, { sticky: true })
        else deps.ui.notify(message, { sticky: true })
      }
    }
  }
  const settle = async (tabId: string, run: (transactionId: TransactionView['id']) => Promise<TransactionView>, done: string | ((view: TransactionView) => string)): Promise<boolean> => {
    const transaction = activeForTab(tabId)
    if (transaction === undefined) return false
    try {
      const view = await run(transaction.id)
      await reload()
      deps.ui.notify(typeof done === 'string' ? done : done(view))
      return true
    } catch (cause) {
      deps.onError(tabId, toUiError(cause))
      await reload()
      return false
    }
  }
  /** SAVEPOINT / ROLLBACK TO on the tab's transaction; the Host's answer is the fresh view. */
  const savepointCommand = async (tabId: string, name: string, command: 'savepoint' | 'rollbackTo'): Promise<boolean> => {
    const transaction = activeForTab(tabId)
    if (transaction === undefined) return false
    if (!SAVEPOINT_NAME.test(name)) { deps.ui.notify(t('保存点名称只能包含字母、数字和下划线，且以字母或下划线开头。'), { sticky: true }); return false }
    const request = { target: { connectionId: transaction.target.connectionId, ...(transaction.target.namespace.length === 0 ? {} : { namespace: [...transaction.target.namespace] }) }, transactionId: transaction.id, name }
    try {
      upsert(command === 'savepoint' ? await deps.api.savepointTransaction(request) : await deps.api.rollbackToSavepoint(request))
      await reload()
      deps.ui.notify(command === 'savepoint' ? t('保存点已建立：{name}', { name }) : t('已回滚到保存点：{name}', { name }))
      return true
    } catch (cause) {
      deps.onError(tabId, toUiError(cause))
      await reload()
      return false
    }
  }

  return {
    store: state,
    reload,
    activeForTab,
    isManual: (tabId) => state.get().manualTabs[tabId] === true,
    setBeginOptions: (tabId, options) => {
      state.update((current) => {
        const existing = current.beginOptions[tabId]
        // A field the caller names is set (to `undefined` = server default); an unnamed one is kept.
        const isolation = 'isolation' in options ? options.isolation : existing?.isolation
        const readOnly = 'readOnly' in options ? options.readOnly : existing?.readOnly
        const next: TransactionBeginOptions = { ...(isolation === undefined ? {} : { isolation }), ...(readOnly === undefined ? {} : { readOnly }) }
        if (existing !== undefined && existing.isolation === next.isolation && existing.readOnly === next.readOnly) return current
        if (existing === undefined && next.isolation === undefined && next.readOnly === undefined) return current
        return { ...current, beginOptions: { ...current.beginOptions, [tabId]: next } }
      })
    },
    beginOptionsFor: (tabId) => {
      const options = state.get().beginOptions[tabId]
      return options === undefined || (options.isolation === undefined && options.readOnly === undefined) ? undefined : options
    },
    toggleManual: (tabId) => {
      if (activeForTab(tabId) !== undefined) { deps.ui.notify(t('当前标签有未结束的事务，请先提交或回滚。'), { sticky: true }); return }
      const manual = !state.get().manualTabs[tabId]
      state.update((current) => ({ ...current, manualTabs: manual ? { ...current.manualTabs, [tabId]: true } : withoutKey(current.manualTabs, tabId) }))
      deps.ui.notify(manual ? t('手动提交：下一次执行将开启事务。') : t('已切换为自动提交。'))
    },
    ensureManualTransaction: async (tabId, target, title, options) => {
      const active = activeForTab(tabId)
      if (active !== undefined) return active
      if (!state.get().manualTabs[tabId]) return undefined
      const transaction = await deps.api.beginTransaction({
        target, label: title,
        ...(options?.isolation === undefined ? {} : { isolation: options.isolation }),
        ...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly }),
      })
      upsert(transaction)
      return transaction
    },
    // A commit the server turned into a rollback (an aborted transaction block) is reported as such.
    commit: (tabId) => settle(tabId, (transactionId) => deps.api.commitTransaction({ transactionId }), (view) => view.outcome === 'ROLLBACK' ? t('提交实际被服务器回滚：事务中有语句失败。') : t('事务已提交。')),
    rollback: (tabId) => settle(tabId, (transactionId) => deps.api.rollbackTransaction({ transactionId }), t('事务已回滚。')),
    savepoint: (tabId, name) => savepointCommand(tabId, name, 'savepoint'),
    rollbackTo: (tabId, name) => savepointCommand(tabId, name, 'rollbackTo'),
    forgetTab: (tabId) => { state.update((current) => ({ ...current, manualTabs: withoutKey(current.manualTabs, tabId), beginOptions: withoutKey(current.beginOptions, tabId) })) },
    watch: async (signal) => {
      let cursor = 0
      const abortedSeen = new Set<string>()
      while (!signal.aborted) {
        try {
          for await (const event of deps.api.watchTransactions(cursor, signal)) {
            cursor = event.seq
            // Server facts a user must see at once: a failed statement aborted the block (only
            // ROLLBACK from here), or a statement committed implicitly and ended the transaction.
            // A rollback to a savepoint clears PG's aborted flag; a later failure must notify again.
            if (event.aborted === false || event.state !== 'active') abortedSeen.delete(event.transactionId)
            if (event.action === 'aborted' && event.aborted === true && !abortedSeen.has(event.transactionId)) {
              abortedSeen.add(event.transactionId)
              deps.ui.notify(t('事务中有语句失败：事务已中止，后续语句会被拒绝，提交将实际回滚。'), { sticky: true })
            }
            if (event.action === 'implicit-commit') {
              abortedSeen.delete(event.transactionId)
              deps.ui.notify(t('这条语句隐式提交了事务（例如 DDL）；事务已结束，下一条语句在事务外运行。'))
            }
            // The event says a transaction changed; the list RPC is the authoritative view.
            await reload()
          }
        } catch (cause) {
          if (signal.aborted) return
          // The journal evicted events behind the cursor: reconcile, then resume at the oldest
          // event the Host still retains. Resetting to 0 would be resync-required forever.
          const minSeq = resyncMinSeq(cause)
          await reload()
          if (signal.aborted) return
          if (minSeq !== undefined) {
            cursor = minSeq - 1
            continue
          }
          await backoff(1_000, signal)
        }
      }
    },
  }
}
