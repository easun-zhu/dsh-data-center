import type { OwnerRef, TransactionEvent, TransactionId, TransactionView } from '../../shared/types.ts'
import type { ResolvedConnection } from './lease-table.ts'

/**
 * Application-facing transaction runtime boundary.
 *
 * Application services describe the transaction command; the runtime owns the pinned lease,
 * idle rollback, fence/drain and event journal. Application code never holds the manager itself.
 */
export interface TransactionRuntimePort {
  begin(definition: ResolvedConnection, owner: OwnerRef): Promise<TransactionView>
  get(id: TransactionId, requester?: OwnerRef): TransactionView | undefined
  list(requester?: OwnerRef): readonly TransactionView[]
  watch(afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<TransactionEvent>
  commit(id: TransactionId, requester?: OwnerRef): Promise<TransactionView>
  rollback(id: TransactionId, requester?: OwnerRef): Promise<TransactionView>
}
