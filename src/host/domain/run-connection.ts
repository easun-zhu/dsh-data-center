/**
 * A per-run connection: acquired from the registry, released by closing (no pool yet; design §6 says
 * agent runs and manual runs share this road — each run opens its own dedicated connection).
 */
import type { Connection } from '../ports/index.ts'
import type { ConnectionRegistry } from './connections.ts'
import type { LeasedDbConnection } from './runner.ts'
import { DomainError } from '../../shared/index.ts'
import type { LeasedConnection, TxConnectionProvider } from './tx-leases.ts'

function unsupported(capability: string): DomainError {
  return new DomainError('database/unsupported', `This connection does not support ${capability}.`, { capability })
}

export class PerRunConnectionProvider implements TxConnectionProvider {
  readonly #connections: ConnectionRegistry
  readonly #open = new Map<LeasedDbConnection, Connection>()

  constructor(connections: ConnectionRegistry) {
    this.#connections = connections
  }

  /** `forceReadOnly` opens a comparison connection of a conversation as a read-only session (D21). */
  async acquire(connectionId: string, database?: string, forceReadOnly = false): Promise<LeasedDbConnection> {
    const record = await this.#connections.get(connectionId)
    const connection = await this.#connections.open(record, undefined, database, { forceReadOnly })
    return this.#leased(connection)
  }

  release(connection: LeasedConnection): void {
    void this.#open.get(connection as LeasedDbConnection)?.close()
    this.#open.delete(connection as LeasedDbConnection)
  }

  destroy(connection: LeasedConnection): void {
    this.release(connection)
  }

  #leased(connection: Connection): LeasedDbConnection {
    const leased: LeasedDbConnection = {
      connection,
      begin: () => connection.tx?.begin() ?? Promise.reject(unsupported('transactions')),
      commit: () => connection.tx?.commit() ?? Promise.reject(unsupported('transactions')),
      rollback: () => connection.tx?.rollback() ?? Promise.reject(unsupported('transactions')),
      inTransaction: () => connection.tx?.inTransaction() ?? false,
    }
    this.#open.set(leased, connection)
    return leased
  }
}
