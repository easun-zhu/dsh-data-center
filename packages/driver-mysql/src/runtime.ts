/** ProductRuntime factories and the DriverContribution loaded by the Cordis plugin entry. */
import mysql from 'mysql2/promise'
import type { Connection as MysqlConnection } from 'mysql2/promise'
import type { ConnectRequest, DriverContribution, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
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
    throw new DriverFault('protocol', `This runtime serves product "${profile.productId}", not "${String(request.productId)}".`, 'DC_PRODUCT_MISMATCH')
  }
  const config = resolveConnectConfig(request)
  const connectionOptions = connectionOptionsFor(config)
  const pending = mysql.createConnection({ ...connectionOptions }) as Promise<MysqlConnection>
  let conn: MysqlConnection
  if (request.signal.aborted) { pending.then((c) => c.destroy(), () => undefined); throw cancelledFault('Connecting was cancelled.') }
  conn = await new Promise<MysqlConnection>((resolve, reject) => {
    let settled = false
    function cleanup(): void { request.signal.removeEventListener('abort', onAbort) }
    function onAbort(): void {
      if (settled) return
      settled = true
      cleanup()
      pending.then((c) => c.destroy(), () => undefined)
      reject(cancelledFault('Connecting was cancelled.'))
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (connection) => {
        if (settled) { try { connection.destroy() } catch { /* closed */ } return }
        settled = true
        cleanup()
        resolve(connection)
      },
      (error: unknown) => { if (settled) return; settled = true; cleanup(); reject(error) },
    )
  })
  try {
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

const runtimes = new Map<string, ProductRuntime>()

/** Product-specific code is loaded lazily; constructing a runtime opens no physical connection. */
export async function loadProduct(productId: string): Promise<ProductRuntime> {
  if (!isMysqlProductId(productId)) throw new Error(`Unknown MySQL DriverPack product "${productId}".`)
  let runtime = runtimes.get(productId)
  if (runtime === undefined) {
    runtime = createProductRuntime(MYSQL_PROFILES[productId])
    runtimes.set(productId, runtime)
  }
  return runtime
}

export const contribution: DriverContribution = Object.freeze({ manifest, load: loadProduct })

export { manifest }
