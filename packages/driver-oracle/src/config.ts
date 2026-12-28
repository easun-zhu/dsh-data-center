import type { ConnectionDraft, ConnectionIssue, JsonObject } from '@dsh-data-center/driver-sdk/runtime'

export type OracleTlsMode = 'disabled' | 'prefer' | 'require'

export interface OracleConnectionConfig {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly service: string
  readonly tls: OracleTlsMode
  readonly password?: string
}

const HOST = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?$/
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const CONTROL = /[\u0000-\u001f\u007f]/
const TLS: readonly OracleTlsMode[] = ['disabled', 'prefer', 'require']

/** Validates the declarative fields and resolves defaults. Never includes secret values in issues. */
export function readOracleConfig(options: JsonObject, secrets?: Readonly<Record<string, string>>): { config?: OracleConnectionConfig; issues: ConnectionIssue[] } {
  const issues: ConnectionIssue[] = []
  const push = (path: string, message: string): void => { issues.push({ path, message }) }

  const rawHost = options.host
  let host = 'localhost'
  if (rawHost !== undefined && rawHost !== null) {
    if (typeof rawHost !== 'string') push('host', 'Host must be text.')
    else if (rawHost.trim() === '') push('host', 'Host is required.')
    else if (rawHost.trim().length > 253 || !HOST.test(rawHost.trim())) push('host', 'Host must be a hostname or IPv4 address (no protocol, port, path or spaces).')
    else host = rawHost.trim()
  }

  const rawPort = options.port
  let port = 1521
  if (rawPort !== undefined && rawPort !== null) {
    const candidate = typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim()) ? Number(rawPort) : rawPort
    if (typeof candidate !== 'number' || !Number.isInteger(candidate) || candidate < 1 || candidate > 65535) {
      push('port', 'Port must be an integer between 1 and 65535.')
    } else port = candidate
  }

  let user = ''
  if (typeof options.user !== 'string' || options.user.trim() === '') push('user', 'User is required.')
  else {
    user = options.user.trim()
    if (CONTROL.test(user)) push('user', 'User must not contain control characters.')
  }

  let service = ''
  if (typeof options.service !== 'string' || options.service.trim() === '') push('service', 'Service is required.')
  else {
    service = options.service.trim()
    if (service.length > 255 || !SERVICE.test(service)) push('service', 'Service must contain only letters, digits, dot, underscore or hyphen.')
  }

  const rawTls = options.tls
  let tls: OracleTlsMode = 'disabled'
  if (rawTls !== undefined && rawTls !== null) {
    if (typeof rawTls !== 'string' || !TLS.includes(rawTls as OracleTlsMode)) push('tls', 'TLS must be disabled, prefer or require.')
    else tls = rawTls as OracleTlsMode
  }

  const password = secrets?.password
  if (password !== undefined && typeof password !== 'string') push('password', 'Password must be text.')

  return issues.length === 0
    ? { config: { host, port, user, service, tls, ...(password === undefined ? {} : { password }) }, issues }
    : { issues }
}

export function validateOracleConnection(input: ConnectionDraft): ConnectionIssue[] {
  return readOracleConfig(input.options, input.secrets).issues
}

/** Only validated host/service values reach the Easy Connect string. */
export function connectStringFor(config: OracleConnectionConfig, protocol: 'tcp' | 'tcps'): string {
  return `${protocol === 'tcps' ? 'tcps://' : ''}${config.host}:${config.port}/${config.service}`
}

export function tlsProtocols(tls: OracleTlsMode): readonly ('tcp' | 'tcps')[] {
  if (tls === 'disabled') return ['tcp']
  if (tls === 'require') return ['tcps']
  return ['tcps', 'tcp']
}
