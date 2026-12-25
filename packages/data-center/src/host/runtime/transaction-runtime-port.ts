import type { IsolationLevel, ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import type { OwnerRef, TransactionEvent, TransactionId, TransactionView } from '../../shared/types.ts'
import type { ResolvedConnection } from './lease-table.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'

/** What a begin may ask for; the product's `transaction.managed` limits say what it may get. */
export interface TransactionBeginOptions {
  readonly isolation?: IsolationLevel
  readonly readOnly?: boolean
}

/** Savepoint names reach the server verbatim: one plain identifier, no quoting games. */
export const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
export const SAVEPOINT_NAME_MESSAGE = 'A savepoint name is 1–64 letters, digits or underscores and starts with a letter or underscore.'

export interface TransactionLimitsView {
  readonly isolations: readonly IsolationLevel[]
  readonly savepoints: boolean
  readonly readOnlyBegin: boolean
}

/** `limits` of `transaction.managed` — declared in a manifest or probed into capabilities — read defensively; an absent fact is "unsupported". */
export function transactionLimitsOf(limits: unknown): TransactionLimitsView {
  const record = limits !== null && typeof limits === 'object' && !Array.isArray(limits) ? (limits as Record<string, unknown>) : {}
  return {
    isolations: Array.isArray(record.isolations) ? (record.isolations as IsolationLevel[]) : [],
    savepoints: record.savepoints === true,
    readOnlyBegin: record.readOnlyBegin === true,
  }
}

/** The `transaction.managed` limits a product manifest declares. */
export function declaredTransactionLimits(manifest: ProductManifest): TransactionLimitsView {
  return transactionLimitsOf(manifest.features[FEATURE_SLICES.transaction.managed]?.limits)
}

/**
 * Application-facing transaction runtime boundary.
 *
 * Application services describe the transaction command; the runtime owns the pinned lease,
 * idle rollback, fence/drain and event journal. Application code never holds the manager itself.
 */
export interface TransactionRuntimePort {
  begin(definition: ResolvedConnection, owner: OwnerRef, options?: TransactionBeginOptions): Promise<TransactionView>
  get(id: TransactionId, requester?: OwnerRef): TransactionView | undefined
  list(requester?: OwnerRef): readonly TransactionView[]
  watch(afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<TransactionEvent>
  commit(id: TransactionId, requester?: OwnerRef): Promise<TransactionView>
  rollback(id: TransactionId, requester?: OwnerRef): Promise<TransactionView>
  /**
   * SAVEPOINT inside the open transaction (limits `savepoints`); `database/feature-unavailable`
   * otherwise. `definition`, when given, is the target the caller resolved and gated its
   * capabilities on: the manager refuses it unless it is the transaction's own generation.
   */
  savepoint(id: TransactionId, name: string, requester?: OwnerRef, definition?: ResolvedConnection): Promise<TransactionView>
  /** ROLLBACK TO a savepoint; the savepoints after it are dropped and an aborted block may clear. */
  rollbackTo(id: TransactionId, name: string, requester?: OwnerRef, definition?: ResolvedConnection): Promise<TransactionView>
}
