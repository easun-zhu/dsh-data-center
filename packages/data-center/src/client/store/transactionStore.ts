/**
 * Managed transactions: the Host's list (sequence-guarded reload, so a late poll never overrides a
 * newer commit result), per-tab manual-commit mode and commit / rollback. Failures are reported on
 * the owning tab through `onError` (the run store owns per-tab errors) and the list is re-read after
 * every settle so the UI never keeps a transaction the Host already disposed.
 */
import type { TargetRequest, TransactionView } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import { createStateStore, retainArray, Sequence, withoutKey, type StateStore } from './store.ts'
import type { UiStore } from './uiStore.ts'

export interface TransactionState {
  readonly transactions: readonly TransactionView[]
  /** Tabs in manual-commit mode: the next run opens a managed transaction. */
  readonly manualTabs: Readonly<Record<string, boolean>>
}

export interface TransactionStoreDependencies {
  readonly api: Pick<DatabaseApi, 'beginTransaction' | 'commitTransaction' | 'rollbackTransaction' | 'listTransactions' | 'watchTransactions'>
  readonly ui: Pick<UiStore, 'notify'>
  readonly onError: (tabId: string, error: UiError) => void
}

export interface BeginForTab { readonly target: TargetRequest; readonly owner: { readonly kind: 'tab'; readonly id: string }; readonly label?: string }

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
  /** In manual mode without an active transaction, opens one for the tab before a run. */
  ensureManualTransaction(tabId: string, target: TargetRequest, title: string): Promise<TransactionView | undefined>
  commit(tabId: string): Promise<boolean>
  rollback(tabId: string): Promise<boolean>
  /** Drops the tab's manual flag (closed tab); its transaction, if any, was settled by the close flow. */
  forgetTab(tabId: string): void
  /** Follows the Host's transaction journal (settled, lost, idle rollback) until `signal` aborts. */
  watch(signal: AbortSignal): Promise<void>
}

export function selectActiveForTab(transactions: readonly TransactionView[], tabId: string | undefined): TransactionView | undefined {
  if (tabId === undefined) return undefined
  return transactions.find((candidate) => candidate.owner.kind === 'tab' && candidate.owner.id === tabId && candidate.state === 'active')
}

export function createTransactionStore(deps: TransactionStoreDependencies): TransactionStore {
  const state = createStateStore<TransactionState>({ transactions: [], manualTabs: {} })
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
      if (sequence.isCurrent('list', token)) deps.ui.notify(t('事务对账失败：{message}', { message: toUiError(cause).message }))
    }
  }
  const settle = async (tabId: string, run: (transactionId: TransactionView['id']) => Promise<TransactionView>, done: string): Promise<boolean> => {
    const transaction = activeForTab(tabId)
    if (transaction === undefined) return false
    try {
      await run(transaction.id)
      await reload()
      deps.ui.notify(done)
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
    toggleManual: (tabId) => {
      if (activeForTab(tabId) !== undefined) { deps.ui.notify(t('当前标签有未结束的事务，请先提交或回滚。')); return }
      const manual = !state.get().manualTabs[tabId]
      state.update((current) => ({ ...current, manualTabs: manual ? { ...current.manualTabs, [tabId]: true } : withoutKey(current.manualTabs, tabId) }))
      deps.ui.notify(manual ? t('手动提交：下一次执行将开启事务。') : t('已切换为自动提交。'))
    },
    ensureManualTransaction: async (tabId, target, title) => {
      const active = activeForTab(tabId)
      if (active !== undefined) return active
      if (!state.get().manualTabs[tabId]) return undefined
      const transaction = await deps.api.beginTransaction({ target, owner: { kind: 'tab', id: tabId }, label: title })
      upsert(transaction)
      return transaction
    },
    commit: (tabId) => settle(tabId, (transactionId) => deps.api.commitTransaction({ transactionId }), t('事务已提交。')),
    rollback: (tabId) => settle(tabId, (transactionId) => deps.api.rollbackTransaction({ transactionId }), t('事务已回滚。')),
    forgetTab: (tabId) => { state.update((current) => ({ ...current, manualTabs: withoutKey(current.manualTabs, tabId) })) },
    watch: async (signal) => {
      let cursor = 0
      while (!signal.aborted) {
        try {
          for await (const event of deps.api.watchTransactions(cursor, signal)) {
            cursor = event.seq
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
