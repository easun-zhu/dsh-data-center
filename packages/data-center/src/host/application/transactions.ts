import type { OwnerRef, TargetRequest, TransactionEvent, TransactionId, TransactionView } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import type { TransactionManager } from '../runtime/transactions.ts'

export class TransactionService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #transactions: TransactionManager
  constructor(resolver: ConnectionResolver, capabilities: CapabilityService, transactions: TransactionManager) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#transactions = transactions
  }
  async begin(target: TargetRequest, owner: OwnerRef, options: { readonly bindingRole?: 'primary' | 'comparison' } = {}): Promise<TransactionView> {
    const definition = await this.#resolver.resolve(target, options.bindingRole === undefined ? {} : { bindingRole: options.bindingRole })
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, 'transaction.managed')
    return this.#transactions.begin(definition, owner)
  }
  get(id: TransactionId): TransactionView | undefined { return this.#transactions.get(id) }
  list(): readonly TransactionView[] { return this.#transactions.list() }
  watch(afterSeq: number, signal: AbortSignal): AsyncIterable<TransactionEvent> { return this.#transactions.watch(afterSeq, signal) }
  commit(id: TransactionId): Promise<TransactionView> { return this.#transactions.commit(id) }
  rollback(id: TransactionId): Promise<TransactionView> { return this.#transactions.rollback(id) }
}
