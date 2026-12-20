/**
 * SQLite adapter (design §7.2, D14 `sqlite+native`): one flavor, the Node built-in `node:sqlite` behind a
 * process boundary (runner.ts / process.ts). Facts from S5 and the M3 probe: integers as BigInt, binary
 * as Uint8Array, `isTransaction` for the tx truth, `EXPLAIN QUERY PLAN` text plans, no sessions/routines.
 */
import type { Adapter, Connection, ResolvedConnection } from '../../ports/index.ts'
import { SqliteConnection } from './connection.ts'

export class SqliteAdapter implements Adapter {
  readonly engine = 'sqlite' as const
  readonly flavors = ['native'] as const

  async connect(resolved: ResolvedConnection, signal?: AbortSignal): Promise<Connection> {
    return SqliteConnection.open(resolved, signal)
  }
}

export { SqliteConnection } from './connection.ts'
export { SqliteProcessClient, SqliteRunnerError } from './process.ts'
export { mapDriverError } from './errors.ts'
