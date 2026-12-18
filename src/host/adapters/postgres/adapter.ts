/**
 * PostgreSQL adapter (design §7.2): the `postgres` engine, native flavor only — openGauss and the like
 * are not targets (basic abilities may work, managed ones stay closed by the capability table).
 */
import type { Adapter, Connection, ResolvedConnection } from '../../ports/index.ts'
import { PostgresConnection } from './connection.ts'

export class PostgresAdapter implements Adapter {
  readonly engine = 'postgres' as const
  readonly flavors = ['native'] as const

  async connect(resolved: ResolvedConnection, signal?: AbortSignal): Promise<Connection> {
    return PostgresConnection.open(resolved, signal)
  }
}
