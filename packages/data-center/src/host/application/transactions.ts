import type { OwnerRef, TargetRequest, TransactionEvent, TransactionId, TransactionView } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import type { TransactionRuntimePort } from '../runtime/transaction-runtime-port.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'

export class TransactionService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #transactions: TransactionRuntimePort
  constructor(resolver: ConnectionResolver, capabilities: CapabilityService, transactions: TransactionRuntimePort) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#transactions = transactions
  }
  async begin(target: TargetRequest, owner: OwnerRef, options: { readonly bindingRole?: 'primary' | 'comparison' } = {}): Promise<TransactionView> {
    const definition = await this.#resolver.resolve(target, options.bindingRole === undefined ? {} : { bindingRole: options.bindingRole })
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.transaction.managed)
    return this.#transactions.begin(definition, owner)
  }
  get(id: TransactionId, requester?: OwnerRef): TransactionView | undefined { return this.#transactions.get(id, requester) }
  list(requester?: OwnerRef): readonly TransactionView[] { return this.#transactions.list(requester) }
  watch(afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<TransactionEvent> { return this.#transactions.watch(afterSeq, signal, requester) }
  commit(id: TransactionId, requester?: OwnerRef): Promise<TransactionView> { return this.#transactions.commit(id, requester) }
  rollback(id: TransactionId, requester?: OwnerRef): Promise<TransactionView> { return this.#transactions.rollback(id, requester) }
}
