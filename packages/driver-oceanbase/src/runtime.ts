/** Native OceanBase MySQL runtime: OceanBase routing over the shared mysql2 session kernel. */
import type { Connection as MysqlConnection, ConnectionOptions } from 'mysql2/promise'
import type { ConnectRequest, DriverContribution, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { DriverFault } from '@dsh-data-center/driver-sdk/runtime'
import {
  MysqlSession, cancelledFault, classifyMysqlError, openMysqlConnection, valueCodec,
} from '@dsh-data-center/database-kit/mysql'
import { manifest } from './manifest.ts'
import { resolveOceanBaseConfig, validateOceanBaseConnection } from './config.ts'
import { OCEANBASE_MYSQL_PROFILE, OCEANBASE_PRODUCT_ID } from './profiles.ts'

export interface OceanBaseRuntimeDeps {
  readonly createConnection?: (options: ConnectionOptions) => Promise<MysqlConnection>
  readonly createSecondary?: (options: ConnectionOptions) => Promise<MysqlConnection>
  readonly onWarning?: (message: string) => void
}

export async function connectOceanBase(
  request: ConnectRequest,
  profile = OCEANBASE_MYSQL_PROFILE,
  deps: OceanBaseRuntimeDeps = {},
): Promise<MysqlSession> {
  if (request.signal.aborted) throw cancelledFault('Connecting was cancelled.')
  if (request.productId !== profile.productId) {
    throw new DriverFault('protocol', `This runtime serves product "${profile.productId}", not "${String(request.productId)}".`, { driverCode: 'DC_PRODUCT_MISMATCH' })
  }
  const config = resolveOceanBaseConfig(request)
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

export function createOceanBaseRuntime(
  productId: string,
  deps: OceanBaseRuntimeDeps = {},
): ProductRuntime {
  if (productId !== OCEANBASE_PRODUCT_ID) throw new Error(`The OceanBase DriverPack has no native product "${productId}".`)
  return {
    validateConnection: async (input) => validateOceanBaseConnection(input, OCEANBASE_MYSQL_PROFILE),
    connect: async (request: ConnectRequest): Promise<DriverSession> => await connectOceanBase(request, OCEANBASE_MYSQL_PROFILE, deps),
    valueCodec,
    classifyError: classifyMysqlError,
  }
}

export async function loadProduct(productId: string): Promise<ProductRuntime> {
  return createOceanBaseRuntime(productId)
}

export const contribution: DriverContribution = Object.freeze({ manifest, load: loadProduct })

export { manifest }
