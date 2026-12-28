/** Connection option parsing and mysql2 connection configuration shared by MySQL-compatible drivers. */
import { readFileSync } from 'node:fs'
import type { ConnectionIssue, JsonObject } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectRequest, ConnectionDraft } from '@dsh-data-center/driver-sdk/runtime'
import type { ConnectionOptions } from 'mysql2/promise'
import { DriverFault } from './errors.ts'
import type { MysqlProductProfile } from './profiles.ts'

/**
 * TLS modes in libpq's vocabulary: `prefer` tries TLS without verifying and falls back to plaintext when
 * the handshake fails; `require` encrypts but does not verify; `verify-ca` checks the chain (the given CA
 * or the system roots) and not the host name; `verify-full` checks both.
 */
export type TlsMode = 'disabled' | 'prefer' | 'require' | 'verify-ca' | 'verify-full'
export const TLS_MODES: readonly TlsMode[] = Object.freeze(['disabled', 'prefer', 'require', 'verify-ca', 'verify-full'])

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
  /** PEM file paths for `require` (client certificate) and the `verify-*` modes (trust anchor); absent uses the system roots. */
  readonly sslCa?: string
  readonly sslCert?: string
  readonly sslKey?: string
}

function invalid(message: string): DriverFault {
  return new DriverFault('protocol', message, { driverCode: 'DC_INVALID_OPTIONS' })
}

function tlsOf(value: unknown): TlsMode {
  if (value === undefined || value === null) return 'disabled'
  if ((TLS_MODES as readonly string[]).includes(value as string)) return value as TlsMode
  throw invalid(`tls must be one of: ${TLS_MODES.join(', ')}.`)
}

function optionalPath(value: unknown, key: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw invalid(`${key} must be a file path string.`)
  return value.trim() === '' ? undefined : value.trim()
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
  const sslCa = optionalPath(options.sslCa, 'sslCa')
  const sslCert = optionalPath(options.sslCert, 'sslCert')
  const sslKey = optionalPath(options.sslKey, 'sslKey')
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
    ...(sslCa === undefined ? {} : { sslCa }),
    ...(sslCert === undefined ? {} : { sslCert }),
    ...(sslKey === undefined ? {} : { sslKey }),
  }
}

/**
 * The mysql2 `ssl` object for a mode: mysql2 verifies the certificate chain when `rejectUnauthorized`
 * is set and additionally checks the host name only when `verifyIdentity` is set (its default is off).
 */
export function sslForTls(tls: TlsMode): { rejectUnauthorized: boolean; verifyIdentity: boolean } | undefined {
  if (tls === 'disabled') return undefined
  const verified = tls === 'verify-ca' || tls === 'verify-full'
  return { rejectUnauthorized: verified, verifyIdentity: tls === 'verify-full' }
}

/** PEM material read from the configured paths; a file that cannot be read is a configuration error, not a disconnect. */
export function tlsMaterialFor(config: Pick<MysqlConnectConfig, 'sslCa' | 'sslCert' | 'sslKey'>, read: (path: string) => string = defaultRead): { ca?: string; cert?: string; key?: string } {
  const material: { ca?: string; cert?: string; key?: string } = {}
  for (const [key, path] of [['ca', config.sslCa], ['cert', config.sslCert], ['key', config.sslKey]] as const) {
    if (path === undefined) continue
    let text: string
    try { text = read(path) } catch (error) {
      throw new DriverFault('protocol', `Cannot read the TLS ${key} file "${path}": ${error instanceof Error ? error.message : String(error)}`, { driverCode: 'DC_TLS_FILE' })
    }
    if (text.trim() !== '') material[key] = text
  }
  return material
}

function defaultRead(path: string): string {
  return readFileSync(path, 'utf8')
}

export function connectionOptionsFor(config: MysqlConnectConfig, read: (path: string) => string = defaultRead): ConnectionOptions {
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
    // `-LOCAL_FILES` removes CLIENT_LOCAL_FILES from mysql2's defaults: the server can then never ask
    // this client to stream a local file (`LOAD DATA LOCAL INFILE` is refused at the capability level).
    flags: ['FOUND_ROWS', '-LOCAL_FILES'],
    ...FIDELITY,
  }
  if (config.password !== undefined) options.password = config.password
  if (config.database !== undefined && config.database !== '') options.database = config.database
  const ssl = sslForTls(config.tls)
  if (ssl !== undefined) {
    const material = tlsMaterialFor(config, read)
    options.ssl = { ...ssl, ...(material.ca === undefined ? {} : { ca: material.ca }), ...(material.cert === undefined ? {} : { cert: material.cert }), ...(material.key === undefined ? {} : { key: material.key }) }
  }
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
  if (tls !== undefined && tls !== null && !(TLS_MODES as readonly string[]).includes(tls as string)) {
    issues.push({ path: 'tls', message: `TLS must be one of: ${TLS_MODES.join(', ')}.` })
  }
  for (const key of ['sslCa', 'sslCert', 'sslKey'] as const) {
    const value = options[key]
    if (value !== undefined && value !== null && typeof value !== 'string') issues.push({ path: key, message: `${key} must be a file path string when provided.` })
  }
  const password = input.secrets?.password
  if (password !== undefined && typeof password !== 'string') {
    issues.push({ path: 'password', message: 'Password must be a string when provided.' })
  }
  // TLS material is read on connect; catch the common configuration mistakes at validate time
  // with a field issue instead of letting a saved connection fail later as a protocol error.
  if (tls !== 'disabled') {
    const cert = typeof options.sslCert === 'string' ? options.sslCert.trim() : ''
    const key = typeof options.sslKey === 'string' ? options.sslKey.trim() : ''
    if (cert !== '' && key === '') issues.push({ path: 'sslKey', message: 'sslKey is required when sslCert is provided.' })
    if (key !== '' && cert === '') issues.push({ path: 'sslCert', message: 'sslCert is required when sslKey is provided.' })
    for (const field of ['sslCa', 'sslCert', 'sslKey'] as const) {
      const path = typeof options[field] === 'string' ? options[field].trim() : ''
      if (path === '') continue
      let text: string
      try { text = readFileSync(path, 'utf8') } catch (error) {
        issues.push({ path: field, message: `Cannot read the TLS file "${path}": ${error instanceof Error ? error.message : String(error)}` })
        continue
      }
      if (text.trim() === '') {
        issues.push({ path: field, message: `The TLS file "${path}" is empty.` })
        continue
      }
      const expected = field === 'sslKey' ? /-----BEGIN [A-Z ]*PRIVATE KEY-----/ : /-----BEGIN (?:TRUSTED )?CERTIFICATE-----/
      if (!expected.test(text)) issues.push({ path: field, message: `The TLS file "${path}" does not look like PEM ${field === 'sslKey' ? 'private key' : 'certificate'} material.` })
    }
  }
  return issues
}
