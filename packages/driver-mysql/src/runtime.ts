/** Native MySQL runtime backed by the shared mysql2 kernel. */
import type { Connection as MysqlConnection, ConnectionOptions } from 'mysql2/promise'
import type { ConnectRequest, DriverContribution, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { DriverFault } from '@dsh-data-center/driver-sdk/runtime'
import {
  MysqlSession, cancelledFault, classifyMysqlError, openMysqlConnection, resolveConnectConfig, validateConnectionInput, valueCodec,
} from '@dsh-data-center/database-kit/mysql'
import { manifest } from './manifest.ts'
import { MYSQL_PROFILES, isMysqlProductId, type MysqlProductId } from './profiles.ts'

export interface MysqlRuntimeDeps {
  readonly createConnection?: (options: ConnectionOptions) => Promise<MysqlConnection>
  readonly createSecondary?: (options: ConnectionOptions) => Promise<MysqlConnection>
  readonly onWarning?: (message: string) => void
}

export async function connectWithSignal(
  request: ConnectRequest,
  profile: (typeof MYSQL_PROFILES)[MysqlProductId],
  deps: MysqlRuntimeDeps = {},
): Promise<MysqlSession> {
  if (request.signal.aborted) throw cancelledFault('Connecting was cancelled.')
  if (request.productId !== profile.productId) {
    throw new DriverFault('protocol', `This runtime serves product "${profile.productId}", not "${String(request.productId)}".`, { driverCode: 'DC_PRODUCT_MISMATCH' })
  }
  const config = resolveConnectConfig(request)
  const opened = await openMysqlConnection(config, request.signal, deps)
  try {
    const session = new MysqlSession(opened.connection, config, profile, opened.options, {
      tls: opened.tls,
      ...(deps.createSecondary === undefined ? {} : { createSecondary: deps.createSecondary }),
    })
    await session.initialize(request.signal)
    if (request.signal.aborted) { await session.close(); throw cancelledFault('Connecting was cancelled.') }
    return session
  } catch (error) {
    try { opened.connection.destroy() } catch { /* already closed */ }
    if (request.signal.aborted) throw cancelledFault('Connecting was cancelled.')
    throw error
  }
}

export function createProductRuntime(
  profile: (typeof MYSQL_PROFILES)[MysqlProductId],
  deps: MysqlRuntimeDeps = {},
): ProductRuntime {
  return {
    validateConnection: async (input) => validateConnectionInput(input, profile),
    connect: async (request: ConnectRequest): Promise<DriverSession> => await connectWithSignal(request, profile, deps),
    valueCodec,
    classifyError: classifyMysqlError,
  }
}

export async function loadProduct(productId: string): Promise<ProductRuntime> {
  if (!isMysqlProductId(productId)) throw new Error(`Unknown MySQL DriverPack product "${productId}".`)
  return createProductRuntime(MYSQL_PROFILES[productId])
}

export const contribution: DriverContribution = Object.freeze({ manifest, load: loadProduct })

export { manifest }
