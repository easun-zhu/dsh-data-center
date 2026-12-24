/** Connection option parsing and mysql2 connection configuration. */
import type { ConnectionIssue, JsonObject } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectRequest, ConnectionDraft } from '@dsh-data-center/driver-sdk/runtime'
import type { ConnectionOptions } from 'mysql2/promise'
import { DriverFault } from './errors.ts'
import type { MysqlProductProfile } from './profiles.ts'

export type TlsMode = 'disabled' | 'prefer' | 'require'

/** Fidelity flags every primary connection uses. jsonStrings keeps JSON text distinguishable from SQL NULL. */
export const FIDELITY = {
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: true,
  rowsAsArray: true,
} as const

export interface MysqlConnectConfig {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password?: string
  readonly database?: string
  readonly tls: TlsMode
  readonly connectTimeout: number
  /** Server-side statement bound in milliseconds; 0 leaves the Host's timer as the only bound. */
  readonly statementMs: number
  readonly readOnly: boolean
}

function invalid(message: string): DriverFault {
  return new DriverFault('protocol', message, { driverCode: 'DC_INVALID_OPTIONS' })
}

function tlsOf(value: unknown): TlsMode {
  if (value === undefined || value === null) return 'prefer'
  if (value === 'disabled' || value === 'prefer' || value === 'require') return value
  throw invalid('tls must be one of: disabled, prefer, require.')
}

/** Parse validated connection options into the runtime configuration (defaults mirror the manifest). */
/**
 * The target's namespace is the database the physical connection opens on, so unqualified names in a
 * run resolve where the catalog, the SQL tab and the Agent binding say they do. Without a namespace
 * the record's default `database` option applies.
 */
export function resolveConnectConfig(request: Pick<ConnectRequest, 'options' | 'secrets' | 'timeouts' | 'access'> & { readonly namespace?: readonly string[] }): MysqlConnectConfig {
  const options: JsonObject = request.options ?? {}
  if (request.namespace !== undefined && request.namespace.length > 1) throw invalid('MySQL object names have one namespace level: the database.')
  const hostValue = options.host
  const host = hostValue === undefined || hostValue === null ? 'localhost' : hostValue
  if (typeof host !== 'string' || host.trim() === '') throw invalid('host must be a non-empty string.')
  const portValue = options.port
  let port = 3306
  if (portValue !== undefined && portValue !== null) {
    if (typeof portValue !== 'number' || !Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
      throw invalid('port must be an integer between 1 and 65535.')
    }
    port = portValue
  }
  const user = options.user
  if (typeof user !== 'string' || user.trim() === '') throw invalid('user is required.')
  const namespaceDatabase = request.namespace?.[0]
  const databaseValue = namespaceDatabase !== undefined && namespaceDatabase !== '' ? namespaceDatabase : options.database
  let database: string | undefined
  if (databaseValue !== undefined && databaseValue !== null) {
    if (typeof databaseValue !== 'string') throw invalid('database must be a string.')
    if (databaseValue !== '') database = databaseValue
  }
  const tls = tlsOf(options.tls)
  const password = request.secrets?.password
  const connectMs = request.timeouts?.connectMs
  const connectTimeout = typeof connectMs === 'number' && Number.isFinite(connectMs) && connectMs > 0 ? Math.trunc(connectMs) : 10_000
  const requestedStatementMs = request.timeouts?.statementMs
  const statementMs = typeof requestedStatementMs === 'number' && Number.isFinite(requestedStatementMs) && requestedStatementMs > 0 ? Math.trunc(requestedStatementMs) : 0
  return {
    host, port, user, tls, connectTimeout, statementMs,
    readOnly: request.access === 'read-only',
    ...(typeof password === 'string' ? { password } : {}),
    ...(database === undefined ? {} : { database }),
  }
}

export function sslForTls(tls: TlsMode): { rejectUnauthorized: boolean } | undefined {
  if (tls === 'disabled') return undefined
  return { rejectUnauthorized: tls === 'require' }
}

export function connectionOptionsFor(config: MysqlConnectConfig): ConnectionOptions {
  const options: Record<string, unknown> = {
    host: config.host,
    port: config.port,
    user: config.user,
    connectTimeout: config.connectTimeout,
    multipleStatements: false,
    namedPlaceholders: false,
    jsonStrings: true,
    // CLIENT_FOUND_ROWS makes affectedRows report matched rows, not changed rows: an UPDATE that
    // matches the optimistic WHERE but writes an identical value must not be mistaken for a conflict.
    // The flag is additive to mysql2's defaults, so it stays pinned even if those defaults change.
    flags: ['FOUND_ROWS'],
    ...FIDELITY,
  }
  if (config.password !== undefined) options.password = config.password
  if (config.database !== undefined && config.database !== '') options.database = config.database
  const ssl = sslForTls(config.tls)
  if (ssl !== undefined) options.ssl = ssl
  return options as ConnectionOptions
}

/** Manifest fields are checked by core too; the driver contributes cross-field / runtime checks. */
export function validateConnectionInput(input: ConnectionDraft, profile: MysqlProductProfile): ConnectionIssue[] {
  const issues: ConnectionIssue[] = []
  if (input.productId !== profile.productId) {
    issues.push({ path: 'productId', message: `This runtime serves product "${profile.productId}", not "${input.productId}".` })
  }
  const options = input.options
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    issues.push({ path: 'options', message: 'Connection options must be an object.' })
    return issues
  }
  const host = options.host
  if (host !== undefined && host !== null && (typeof host !== 'string' || host.trim() === '')) {
    issues.push({ path: 'host', message: 'Host must be a non-empty string.' })
  }
  const port = options.port
  if (port !== undefined && port !== null && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)) {
    issues.push({ path: 'port', message: 'Port must be an integer between 1 and 65535.' })
  }
  const user = options.user
  if (typeof user !== 'string' || user.trim() === '') issues.push({ path: 'user', message: 'User is required.' })
  const database = options.database
  if (database !== undefined && database !== null && typeof database !== 'string') {
    issues.push({ path: 'database', message: 'Database must be a string when provided.' })
  }
  const tls = options.tls
  if (tls !== undefined && tls !== null && tls !== 'disabled' && tls !== 'prefer' && tls !== 'require') {
    issues.push({ path: 'tls', message: 'TLS must be one of: disabled, prefer, require.' })
  }
  const password = input.secrets?.password
  if (password !== undefined && typeof password !== 'string') {
    issues.push({ path: 'password', message: 'Password must be a string when provided.' })
  }
  return issues
}
