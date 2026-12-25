/**
 * ProductRuntime factories and the DriverContribution loaded by the Cordis plugin entry. Connecting asks
 * mysql2 for a connection; with `tls: prefer` a failed TLS handshake gets one plaintext retry, which is
 * reported to `onWarning` (the Host's log) and in the session's `probe().facts.tls`.
 */
import mysql from 'mysql2/promise'
import type { Connection as MysqlConnection, ConnectionOptions } from 'mysql2/promise'
import { isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import type { ConnectRequest, DriverContribution, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { raceAbort } from '@dsh-data-center/driver-sdk/runtime'
import { valueCodec } from './codec.ts'
import { connectionOptionsFor, resolveConnectConfig, validateConnectionInput } from './config.ts'
import { DriverFault, cancelledFault, classifyMysqlError, errorMessage, isTlsHandshakeFailure } from './errors.ts'
import { manifest } from './manifest.ts'
import { MYSQL_PROFILES, isMysqlProductId, type MysqlProductProfile } from './profiles.ts'
import { MysqlSession } from './session.ts'

export interface MysqlRuntimeDeps {
  /** Test seam: replaces `mysql.createConnection` for the primary connection. */
  readonly createConnection?: (options: ConnectionOptions) => Promise<MysqlConnection>
  /** Test seam: replaces `mysql.createConnection` for cancel / session-kill secondary connections. */
  readonly createSecondary?: (options: ConnectionOptions) => Promise<MysqlConnection>
  /** Receives non-fatal warnings (a `prefer` TLS handshake that fell back to plaintext). */
  readonly onWarning?: (message: string) => void
}

const defaultCreateConnection = (options: ConnectionOptions): Promise<MysqlConnection> => mysql.createConnection({ ...options }) as Promise<MysqlConnection>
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

/** One dial bounded by the signal: a connection that finishes after the caller stopped waiting is destroyed, never leaked. */
async function dial(create: (options: ConnectionOptions) => Promise<MysqlConnection>, options: ConnectionOptions, signal: AbortSignal): Promise<MysqlConnection> {
  return await raceAbort(create({ ...options }), signal, {
    abortedError: () => cancelledFault('Connecting was cancelled.'),
    onLate: (settled) => { if (settled.ok) { try { settled.value.destroy() } catch { /* closed */ } } },
  })
}

export async function connectWithSignal(request: ConnectRequest, profile: MysqlProductProfile, deps: MysqlRuntimeDeps = {}): Promise<MysqlSession> {
  if (request.signal.aborted) throw cancelledFault('Connecting was cancelled.')
  if (request.productId !== profile.productId) {
    throw new DriverFault('protocol', `This runtime serves product "${profile.productId}", not "${String(request.productId)}".`, { driverCode: 'DC_PRODUCT_MISMATCH' })
  }
  const create = deps.createConnection ?? defaultCreateConnection
  const warn = deps.onWarning ?? defaultWarning
  const config = resolveConnectConfig(request)
  const connectionOptions = connectionOptionsFor(config)
  let effectiveOptions: ConnectionOptions = connectionOptions
  // The dial is never abandoned: if the caller stops waiting, a connection that still arrives is destroyed.
  let conn: MysqlConnection
  let tls: 'tls' | 'plaintext-fallback' | undefined = config.tls === 'disabled' ? undefined : 'tls'
  try {
    conn = await dial(create, connectionOptions, request.signal)
  } catch (error) {
    if (request.signal.aborted) throw cancelledFault('Connecting was cancelled.')
    // `prefer` wants TLS but not at the price of the connection: a server without TLS (or with a broken
    // handshake) is contacted once more in plaintext, and the downgrade is said out loud.
    if (config.tls !== 'prefer' || !isTlsHandshakeFailure(error)) throw error
    const plain = { ...connectionOptions } as Record<string, unknown>
    delete plain.ssl
    warn(`db.mysql.tls-fallback: TLS handshake with ${config.host}:${config.port} failed (${errorMessage(error)}); connecting without TLS as tls=prefer allows`)
    conn = await dial(create, plain as ConnectionOptions, request.signal)
    effectiveOptions = plain as ConnectionOptions
    tls = 'plaintext-fallback'
  }
  try {
    conn.on('error', () => undefined)
    if (config.tls === 'verify-full') {
      const identityError = ipPeerIdentityError(conn, config.host)
      if (identityError !== undefined) {
        throw new DriverFault('protocol', `TLS certificate is not valid for ${config.host}: ${identityError}`, { driverCode: 'DC_TLS_IDENTITY' })
      }
    }
    const session = new MysqlSession(conn, config, profile, effectiveOptions, {
      tls,
      ...(deps.createSecondary === undefined ? {} : { createSecondary: deps.createSecondary }),
    })
    await session.initialize(request.signal)
    if (request.signal.aborted) { await session.close(); throw cancelledFault('Connecting was cancelled.') }
    return session
  } catch (error) {
    try { conn.destroy() } catch { /* already closed */ }
    if (request.signal.aborted) throw cancelledFault('Connecting was cancelled.')
    throw error
  }
}

export function createProductRuntime(profile: MysqlProductProfile, deps: MysqlRuntimeDeps = {}): ProductRuntime {
  return {
    validateConnection: async (input) => validateConnectionInput(input, profile),
    connect: async (request: ConnectRequest): Promise<DriverSession> => await connectWithSignal(request, profile, deps),
    valueCodec,
    classifyError: classifyMysqlError,
  }
}

/**
 * Product-specific code is loaded lazily; constructing a runtime opens no physical connection. Core's
 * DriverCatalog caches the runtime per product, so no second cache lives here.
 */
export async function loadProduct(productId: string): Promise<ProductRuntime> {
  if (!isMysqlProductId(productId)) throw new Error(`Unknown MySQL DriverPack product "${productId}".`)
  return createProductRuntime(MYSQL_PROFILES[productId])
}

export const contribution: DriverContribution = Object.freeze({ manifest, load: loadProduct })

export { manifest }
