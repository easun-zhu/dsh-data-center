/**
 * MySQL adapter: the `mysql` engine serves both flavors; the OceanBase flavor only selects a capability
 * profile (design D14), so no second copy of execute/metadata/tx code exists.
 */
import type { Adapter, Connection, ResolvedConnection } from '../../ports/index.ts'
import { MySqlConnection } from './connection.ts'

export class MySqlAdapter implements Adapter {
  readonly engine = 'mysql' as const
  readonly flavors = ['native', 'oceanbase'] as const

  async connect(resolved: ResolvedConnection, signal?: AbortSignal): Promise<Connection> {
    return MySqlConnection.open(resolved, signal)
  }
}
