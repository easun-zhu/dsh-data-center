/**
 * Managed transactions mirror (design §12 `transactions`, D12; M3): which SQL tabs hold a transaction on the
 * Host. Fed by the Remote `watch` stream — every event carries the whole snapshot, so a reopened stream
 * needs no replay — and by the tab's own commit mode. Nothing here is persisted: after a reload the mirror is
 * refilled from `transactions()`, and every tab starts in auto-commit again.
 *
 * Modes, as in DBeaver: auto-commit (default) runs every script on a dedicated connection that is released
 * when the run ends; manual mode makes the tab's next run open a transaction on a pinned connection, and
 * 提交 / 回滚 settle it. Switching back to auto-commit commits what the tab holds.
 */
import type { ErrorInfo, TxEvent, TxView } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { toErrorInfo } from './connections.ts'
import { createStore, type Store } from './snapshot.ts'

export type TxOutcome = 'committed' | 'rolled-back' | 'destroyed'

export interface TransactionsState {
  readonly byTab: Readonly<Record<string, TxView>>
  /** Tabs in manual mode (auto-commit off). */
  readonly manual: Readonly<Record<string, boolean>>
  /** How the tab's last transaction ended, so the toolbar can say so after the lease is gone. */
  readonly outcomes: Readonly<Record<string, { readonly kind: TxOutcome; readonly at: number }>>
  readonly busy: Readonly<Record<string, boolean>>
  readonly error: ErrorInfo | null
}

export interface TransactionsStore extends Store<TransactionsState> {
  /** Refills the mirror from the Host and keeps it fed until `dispose()`; reopening after the stream ends. */
  start(): void
  dispose(): void
  readonly watching: () => boolean
  /** The transaction a tab holds right now. */
  of(tabId: string): TxView | undefined
  isManual(tabId: string): boolean
  /** Switches the tab's commit mode; leaving manual mode commits a transaction the tab still holds. */
  setAutoCommit(tabId: string, autoCommit: boolean): Promise<void>
  /** Opens the tab's transaction; the error (if any) is recorded and the result is undefined. */
  begin(tabId: string, connectionId: string, database: string | null): Promise<TxView | undefined>
  commit(tabId: string): Promise<void>
  rollback(tabId: string): Promise<void>
  /** A tab is closing: its transaction is rolled back, its mode and outcome forgotten. */
  releaseTab(tabId: string): Promise<void>
  apply(event: TxEvent): void
}

export interface TransactionsDeps {
  readonly pause?: (ms: number) => Promise<void>
  readonly now?: () => number
}

const REOPEN_DELAY_MS = 2000

export function createTransactionsStore(api: DatabaseApi, deps: TransactionsDeps = {}): TransactionsStore {
  const pause = deps.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = deps.now ?? Date.now
  const store = createStore<TransactionsState>({ byTab: {}, manual: {}, outcomes: {}, busy: {}, error: null })
  let controller: AbortController | undefined
  let stopped = true

  const byTabOf = (snapshot: readonly TxView[]): Readonly<Record<string, TxView>> => Object.fromEntries(snapshot.map((tx) => [tx.tabId, tx]))

  const reopen = async (): Promise<void> => {
    while (!stopped) {
      controller = new AbortController()
      try {
        for await (const event of api.watch(controller.signal)) self.apply(event)
      } catch {
        /* the stream broke off (Host reload, transport): reopened below */
      }
      if (stopped) return
      await pause(REOPEN_DELAY_MS)
    }
  }

  const settle = async (tabId: string, call: 'commitTx' | 'rollbackTx'): Promise<void> => {
    store.update((s) => ({ ...s, busy: { ...s.busy, [tabId]: true }, error: null }))
    try {
      await unwrap(api[call](tabId))
      // The Host's tx/* event follows on the watch stream; dropping the lease here keeps the toolbar from
      // offering 提交 on a lease that is already gone.
      store.update((s) => ({ ...s, byTab: without(s.byTab, tabId), outcomes: { ...s.outcomes, [tabId]: { kind: call === 'commitTx' ? 'committed' : 'rolled-back', at: now() } } }))
    } catch (error) {
      store.update((s) => ({ ...s, error: toErrorInfo(error) }))
    } finally {
      store.update((s) => ({ ...s, busy: { ...s.busy, [tabId]: false } }))
    }
  }

  const self: TransactionsStore = {
    ...store,
    start() {
      if (!stopped) return
      stopped = false
      void unwrap(api.transactions())
        .then((list) => { store.update((s) => ({ ...s, byTab: byTabOf(list) })) })
        .catch((error) => { store.update((s) => ({ ...s, error: toErrorInfo(error) })) })
      void reopen()
    },
    dispose() {
      stopped = true
      controller?.abort()
    },
    watching: () => !stopped,
    of(tabId) { return store.getSnapshot().byTab[tabId] },
    isManual(tabId) { return store.getSnapshot().manual[tabId] === true },
    async setAutoCommit(tabId, autoCommit) {
      if (autoCommit) {
        // Back to auto-commit: what the tab holds is committed first (DBeaver's behaviour); a failed
        // commit keeps the mode so the user can retry or roll back.
        if (self.of(tabId) !== undefined) {
          await self.commit(tabId)
          if (self.of(tabId) !== undefined) return
        }
      }
      store.update((s) => ({ ...s, manual: { ...s.manual, [tabId]: !autoCommit }, ...(autoCommit ? { outcomes: without(s.outcomes, tabId) } : {}) }))
    },
    async begin(tabId, connectionId, database) {
      store.update((s) => ({ ...s, error: null }))
      try {
        const tx = await unwrap(api.beginTx(tabId, connectionId, database))
        // The watch stream reports the same lease right after; merging it here spares the toolbar a round trip.
        store.update((s) => ({ ...s, byTab: { ...s.byTab, [tabId]: tx }, outcomes: without(s.outcomes, tabId) }))
        return tx
      } catch (error) {
        store.update((s) => ({ ...s, error: toErrorInfo(error) }))
        return undefined
      }
    },
    async commit(tabId) { await settle(tabId, 'commitTx') },
    async rollback(tabId) { await settle(tabId, 'rollbackTx') },
    async releaseTab(tabId) {
      if (self.of(tabId) !== undefined) await self.rollback(tabId)
      store.update((s) => ({ ...s, manual: without(s.manual, tabId), outcomes: without(s.outcomes, tabId), busy: without(s.busy, tabId) }))
    },
    apply(event) {
      const byTab = byTabOf(event.snapshot)
      if (event.type === 'tx/begun' || event.type === 'tx/changed') {
        store.update((s) => ({ ...s, byTab, busy: { ...s.busy, [event.tx.tabId]: event.tx.busy }, ...(event.type === 'tx/begun' ? { outcomes: without(s.outcomes, event.tx.tabId), error: null } : {}) }))
        return
      }
      store.update((s) => ({
        ...s, byTab, busy: without(s.busy, event.tabId),
        outcomes: { ...s.outcomes, [event.tabId]: { kind: event.type.slice('tx/'.length) as TxOutcome, at: now() } },
      }))
    },
  }
  return self
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  const { [key]: _dropped, ...rest } = record
  return rest
}
