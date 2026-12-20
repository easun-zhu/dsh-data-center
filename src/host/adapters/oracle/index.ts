/**
 * Oracle adapter (design §7.2, D14 `oracle+native`): node-oracledb in Thin mode, bundled into the Host
 * bundle (no Instant Client). Both flavors reuse this one adapter; the OceanBase flavor stays `deferred`
 * in the product table until a verification environment exists, so it never reaches connect().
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
