/** OceanBase identity resolution plus the standard mysql2 connection configuration. */
import type { ConnectionDraft, ConnectionIssue, JsonObject } from '@dsh-data-center/driver-sdk/runtime'
import {
  resolveConnectConfig, validateConnectionInput, type MysqlConnectConfig, type MysqlProductProfile,
} from '@dsh-data-center/database-kit/mysql'
import { resolveOceanBaseIdentity, validateOceanBaseIdentity } from '@dsh-data-center/database-kit/oceanbase'
import type { ConnectRequest } from '@dsh-data-center/driver-sdk/runtime'
import { DriverFault } from '@dsh-data-center/driver-sdk/runtime'

export function resolveOceanBaseConfig(
  request: Pick<ConnectRequest, 'options' | 'secrets' | 'timeouts' | 'access'> & { readonly namespace?: readonly string[] },
): MysqlConnectConfig {
  const resolved = resolveOceanBaseIdentity(request.options)
  if (resolved.identity === undefined) {
    throw new DriverFault('protocol', `Invalid OceanBase connection options: ${resolved.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`, {
      driverCode: 'DC_OCEANBASE_CONNECTION_INVALID',
    })
  }
  const identity = resolved.identity
  const standardOptions: JsonObject = {
    ...request.options,
    host: identity.host,
    port: identity.port,
    user: identity.loginUser,
  }
  return resolveConnectConfig({ ...request, options: standardOptions })
}

export function validateOceanBaseConnection(
  input: ConnectionDraft,
  profile: MysqlProductProfile,
): ConnectionIssue[] {
  const standard = validateConnectionInput(input, profile)
  const access = validateOceanBaseIdentity(input.options)
  const seen = new Set(standard.map((issue) => `${issue.path}\u0000${issue.message}`))
  return [...standard, ...access.filter((issue) => {
    const key = `${issue.path}\u0000${issue.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })]
}
