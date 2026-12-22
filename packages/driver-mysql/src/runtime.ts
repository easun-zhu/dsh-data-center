/** ProductRuntime factories and the DriverContribution loaded by the Cordis plugin entry. */
import mysql from 'mysql2/promise'
import type { Connection as MysqlConnection } from 'mysql2/promise'
import type { ConnectRequest, DriverContribution, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { raceAbort } from '@dsh-data-center/driver-sdk/runtime'
import { valueCodec } from './codec.ts'
import { connectionOptionsFor, resolveConnectConfig, validateConnectionInput } from './config.ts'
import { dialectRuntime } from './dialect.ts'
import { DriverFault, cancelledFault, classifyMysqlError } from './errors.ts'
import { manifest } from './manifest.ts'
import { MYSQL_PROFILES, isMysqlProductId, type MysqlProductProfile } from './profiles.ts'
import { MysqlSession } from './session.ts'

async function connectWithSignal(request: ConnectRequest, profile: MysqlProductProfile): Promise<MysqlSession> {
  if (request.signal.aborted) throw cancelledFault('Connecting was cancelled.')
  if (request.productId !== profile.productId) {
    throw new DriverFault('protocol', `This runtime serves product "${profile.productId}", not "${String(request.productId)}".`, { driverCode: 'DC_PRODUCT_MISMATCH' })
  }
  const config = resolveConnectConfig(request)
  const connectionOptions = connectionOptionsFor(config)
  // The dial is never abandoned: if the caller stops waiting, a connection that still arrives is destroyed.
  const conn = await raceAbort(mysql.createConnection({ ...connectionOptions }) as Promise<MysqlConnection>, request.signal, {
    abortedError: () => cancelledFault('Connecting was cancelled.'),
    onLate: (settled) => { if (settled.ok) { try { settled.value.destroy() } catch { /* closed */ } } },
  })
  try {
    conn.on('error', () => undefined)
    const session = new MysqlSession(conn, config, profile, connectionOptions)
    await session.initialize(request.signal)
    if (request.signal.aborted) { await session.close(); throw cancelledFault('Connecting was cancelled.') }
    return session
  } catch (error) {
    try { conn.destroy() } catch { /* already closed */ }
    if (request.signal.aborted) throw cancelledFault('Connecting was cancelled.')
    throw error
  }
}

export function createProductRuntime(profile: MysqlProductProfile): ProductRuntime {
  return {
    validateConnection: async (input) => validateConnectionInput(input, profile),
    connect: async (request: ConnectRequest): Promise<DriverSession> => await connectWithSignal(request, profile),
    dialect: dialectRuntime,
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
