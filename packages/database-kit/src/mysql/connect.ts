/** Shared mysql2 dial path: TLS negotiation, identity checks and cancellation-safe connection handoff. */
import mysql from 'mysql2/promise'
import type { Connection as MysqlConnection, ConnectionOptions } from 'mysql2/promise'
import { isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import { DriverFault, raceAbort } from '@dsh-data-center/driver-sdk/runtime'
import { connectionOptionsFor, type MysqlConnectConfig } from './config.ts'
import { cancelledFault, errorMessage, isTlsHandshakeFailure } from './errors.ts'

export interface MysqlConnectionDeps {
  /** Test seam: replaces `mysql.createConnection` for the primary connection. */
  readonly createConnection?: (options: ConnectionOptions) => Promise<MysqlConnection>
  /** Receives non-fatal warnings (for example a `prefer` TLS fallback). */
  readonly onWarning?: (message: string) => void
}

export interface OpenedMysqlConnection {
  readonly connection: MysqlConnection
  readonly options: ConnectionOptions
  readonly tls: 'tls' | 'plaintext-fallback' | undefined
}

const defaultCreateConnection = (options: ConnectionOptions): Promise<MysqlConnection> =>
  mysql.createConnection({ ...options }) as Promise<MysqlConnection>

const defaultWarning = (message: string): void => { console.warn(message) }

/** mysql2 skips hostname verification when `host` is an IP literal; verify-full must still check IP SANs. */
function ipPeerIdentityError(conn: MysqlConnection, host: string): string | undefined {
  if (isIP(host) === 0) return undefined
  const stream = (conn as unknown as { connection?: { stream?: { getPeerCertificate?: (detailed?: boolean) => Record<string, unknown> } } }).connection?.stream
  if (typeof stream?.getPeerCertificate !== 'function') return undefined
  const certificate = stream.getPeerCertificate(true)
  if (certificate === null || certificate === undefined || Object.keys(certificate).length === 0) return undefined
  return checkServerIdentity(host, certificate as never)?.message
}

async function dial(
  create: (options: ConnectionOptions) => Promise<MysqlConnection>,
  options: ConnectionOptions,
  signal: AbortSignal,
): Promise<MysqlConnection> {
  return await raceAbort(create({ ...options }), signal, {
    abortedError: () => cancelledFault('Connecting was cancelled.'),
    onLate: (settled) => { if (settled.ok) { try { settled.value.destroy() } catch { /* closed */ } } },
  })
}

/** Opens one primary connection. The caller owns and must close it on every later failure. */
export async function openMysqlConnection(
  config: MysqlConnectConfig,
  signal: AbortSignal,
  deps: MysqlConnectionDeps = {},
): Promise<OpenedMysqlConnection> {
  if (signal.aborted) throw cancelledFault('Connecting was cancelled.')
  const create = deps.createConnection ?? defaultCreateConnection
  const warn = deps.onWarning ?? defaultWarning
  const connectionOptions = connectionOptionsFor(config)
  let effectiveOptions: ConnectionOptions = connectionOptions
  let tls: 'tls' | 'plaintext-fallback' | undefined = config.tls === 'disabled' ? undefined : 'tls'
  let connection: MysqlConnection
  try {
    connection = await dial(create, connectionOptions, signal)
  } catch (error) {
    if (signal.aborted) throw cancelledFault('Connecting was cancelled.')
    if (config.tls !== 'prefer' || !isTlsHandshakeFailure(error)) throw error
    const plain = { ...connectionOptions } as Record<string, unknown>
    delete plain.ssl
    warn(`db.mysql.tls-fallback: TLS handshake with ${config.host}:${config.port} failed (${errorMessage(error)}); connecting without TLS as tls=prefer allows`)
    connection = await dial(create, plain as ConnectionOptions, signal)
    effectiveOptions = plain as ConnectionOptions
    tls = 'plaintext-fallback'
  }
  try {
    connection.on('error', () => undefined)
    if (config.tls === 'verify-full') {
      const identityError = ipPeerIdentityError(connection, config.host)
      if (identityError !== undefined) {
        throw new DriverFault('protocol', `TLS certificate is not valid for ${config.host}: ${identityError}`, { driverCode: 'DC_TLS_IDENTITY' })
      }
    }
    return { connection, options: effectiveOptions, tls }
  } catch (error) {
    try { connection.destroy() } catch { /* already closed */ }
    throw error
  }
}
