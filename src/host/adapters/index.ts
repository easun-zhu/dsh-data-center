/** Adapter registry plus the built-in adapters. The Domain reaches drivers only through this module. */
import { MySqlAdapter } from './mysql/index.ts'
import { OracleAdapter } from './oracle/index.ts'
import { PostgresAdapter } from './postgres/index.ts'
import { SqliteAdapter } from './sqlite/index.ts'
import { AdapterRegistry } from './registry.ts'

export { AdapterRegistry } from './registry.ts'

/** Registers every adapter compiled into the package: the MySQL family (M0), PostgreSQL (M1), SQLite and Oracle (M3). */
export function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry()
  registry.register(new MySqlAdapter())
  registry.register(new PostgresAdapter())
  registry.register(new SqliteAdapter())
  registry.register(new OracleAdapter())
  return registry
}
