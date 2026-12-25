import type { EffectiveCapabilities } from '@dsh-data-center/driver-sdk/wire'
import type {
  IsolationLevel, OwnerRef, TargetRequest, TransactionEvent, TransactionId, TransactionRollbackToRequest, TransactionSavepointRequest, TransactionView,
} from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import {
  SAVEPOINT_NAME, SAVEPOINT_NAME_MESSAGE, transactionLimitsOf,
  type TransactionBeginOptions, type TransactionLimitsView, type TransactionRuntimePort,
} from '../runtime/transaction-runtime-port.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'

export interface TransactionBeginInput {
  readonly bindingRole?: 'primary' | 'comparison'
  readonly isolation?: IsolationLevel
  readonly readOnly?: boolean
}

/** Live `limits` of `transaction.managed` from the effective capabilities (probe over manifest). */
export function transactionLimitsOfCapabilities(capabilities: EffectiveCapabilities): TransactionLimitsView {
  const feature = capabilities.features[FEATURE_SLICES.transaction.managed]
  return transactionLimitsOf(feature?.state === 'supported' ? feature.limits : undefined)
}

function unsupported(message: string): DomainError {
  return new DomainError('database/feature-unavailable', message, { featureId: FEATURE_SLICES.transaction.managed, reason: 'unsupported' })
}

/** Names reach the server verbatim, so one plain identifier is all that is accepted. */
export function assertSavepointName(name: string): void {
  if (typeof name !== 'string' || !SAVEPOINT_NAME.test(name)) throw new DomainError('database/bad-request', SAVEPOINT_NAME_MESSAGE, { name })
}

export class TransactionService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #transactions: TransactionRuntimePort
  constructor(resolver: ConnectionResolver, capabilities: CapabilityService, transactions: TransactionRuntimePort) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#transactions = transactions
  }
  async begin(target: TargetRequest, owner: OwnerRef, options: TransactionBeginInput = {}): Promise<TransactionView> {
    const definition = await this.#resolver.resolve(target, options.bindingRole === undefined ? {} : { bindingRole: options.bindingRole })
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.transaction.managed)
    // Isolation and read-only begin are sub-capabilities the product declares: refuse before a session opens.
    const limits = transactionLimitsOfCapabilities(capabilities)
    if (options.isolation !== undefined && !limits.isolations.includes(options.isolation)) {
      throw unsupported(`This product does not support the isolation level "${options.isolation}"; it offers: ${limits.isolations.join(', ') || 'none'}.`)
    }
    if (options.readOnly === true && !limits.readOnlyBegin) throw unsupported('This product cannot begin a read-only transaction.')
    const begin: TransactionBeginOptions = {
      ...(options.isolation === undefined ? {} : { isolation: options.isolation }),
      ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    }
    return this.#transactions.begin(definition, owner, begin)
  }
  get(id: TransactionId, requester?: OwnerRef): TransactionView | undefined { return this.#transactions.get(id, requester) }
  list(requester?: OwnerRef): readonly TransactionView[] { return this.#transactions.list(requester) }
  watch(afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<TransactionEvent> { return this.#transactions.watch(afterSeq, signal, requester) }
  commit(id: TransactionId, requester?: OwnerRef): Promise<TransactionView> { return this.#transactions.commit(id, requester) }
  rollback(id: TransactionId, requester?: OwnerRef): Promise<TransactionView> { return this.#transactions.rollback(id, requester) }
  async savepoint(request: TransactionSavepointRequest, owner: OwnerRef): Promise<TransactionView> { return this.#savepoint(request, owner, 'savepoint') }
  async rollbackTo(request: TransactionRollbackToRequest, owner: OwnerRef): Promise<TransactionView> { return this.#savepoint(request, owner, 'rollback-to') }
  async #savepoint(request: TransactionSavepointRequest | TransactionRollbackToRequest, owner: OwnerRef, action: 'savepoint' | 'rollback-to'): Promise<TransactionView> {
    assertSavepointName(request.name)
    const definition = await this.#resolver.resolve(request.target)
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.transaction.managed)
    if (!transactionLimitsOfCapabilities(capabilities).savepoints) throw unsupported('This product does not support savepoints.')
    // The capability gate above was evaluated for this definition; the runtime refuses the command
    // unless the transaction's own generation is exactly this target (never another connection's).
    return action === 'savepoint'
      ? this.#transactions.savepoint(request.transactionId, request.name, owner, definition)
      : this.#transactions.rollbackTo(request.transactionId, request.name, owner, definition)
  }
}
