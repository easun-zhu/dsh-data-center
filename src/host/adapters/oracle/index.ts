/**
 * Oracle adapter (design §7.2, D14 `oracle+native`): node-oracledb in Thin mode, bundled into the Host
 * bundle (no Instant Client). Both flavors reuse this one adapter: the OceanBase flavor (Oracle mode,
 * M4 round 13) takes the same paths with the per-read fallbacks of connection.ts.
 */
import type { Adapter, Connection, ResolvedConnection } from '../../ports/index.ts'
import { OracleConnection } from './connection.ts'

export class OracleAdapter implements Adapter {
  readonly engine = 'oracle' as const
  readonly flavors = ['native', 'oceanbase'] as const

  async connect(resolved: ResolvedConnection, signal?: AbortSignal): Promise<Connection> {
    return OracleConnection.open(resolved, signal)
  }
}

export { OracleConnection } from './connection.ts'
export { mapDriverError } from './errors.ts'
