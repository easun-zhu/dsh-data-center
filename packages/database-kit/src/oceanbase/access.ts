/** OceanBase endpoint and login identity rules shared by native and JDBC transports. */
import type { ConnectionIssue, FieldSpec, JsonObject } from '@dsh-data-center/driver-sdk/wire'

export type OceanBaseAccess = 'observer' | 'odp-cluster' | 'odp-service' | 'raw-observer' | 'raw-odp'
export type OceanBaseRoute = 'observer' | 'odp'

const ACCESS_VALUES: readonly OceanBaseAccess[] = [
  'observer', 'odp-cluster', 'odp-service', 'raw-observer', 'raw-odp',
]

const ACCESS_LABEL: Readonly<Record<OceanBaseAccess, string>> = {
  observer: '直连 OBServer（用户@租户）',
  'odp-cluster': '经 ODP，按租户和集群路由（用户@租户#集群）',
  'odp-service': '经 ODP，按 SERVICE 路由（用户@SERVICE:服务名）',
  'raw-observer': '完整登录名，直连 OBServer',
  'raw-odp': '完整登录名，经 ODP',
}

const CONTROL = /[\u0000-\u001f\u007f]/
const STRUCTURED_PART = /^[^@#:\s]+$/
const COMPLETE_LOGIN = /^[^\s]+$/

function zh(text: string): { readonly zh: string; readonly en: string } {
  return { zh: text, en: text }
}

/** The one selector that determines which login identifier is assembled. */
export const OCEANBASE_ACCESS_FIELD: FieldSpec = {
  key: 'access',
  label: zh('接入方式'),
  kind: 'enum',
  required: true,
  default: 'observer',
  options: ACCESS_VALUES.map((value) => ({ value, label: zh(ACCESS_LABEL[value]) })),
  help: zh('接入方式决定登录名格式和默认端口；不会根据端口号猜测。完整登录名用于云上简写或其他专有格式。'),
}

/** Structured and complete login fields. Host, port, namespace and TLS remain transport-specific fields. */
export function oceanBaseCredentialFields(): FieldSpec[] {
  return [
    OCEANBASE_ACCESS_FIELD,
    {
      key: 'user', label: zh('用户'), kind: 'text', role: 'user', required: true,
      help: zh('结构化接入填基础用户名；完整登录名接入填服务端要求的整串用户名。'),
    },
    {
      key: 'tenant', label: zh('租户'), kind: 'text', required: true,
      visibleWhen: { field: 'access', in: ['observer', 'odp-cluster'] },
      help: zh('直连 OBServer 和 ODP 集群路由必填；SERVICE 路由与完整登录名不使用。'),
    },
    {
      key: 'cluster', label: zh('集群名'), kind: 'text', required: true,
      visibleWhen: { field: 'access', equals: 'odp-cluster' },
      help: zh('仅 ODP 集群路由使用，拼成 用户@租户#集群名；直连 OBServer 不使用集群名。'),
    },
    {
      key: 'service', label: zh('SERVICE 服务名'), kind: 'text', required: true,
      visibleWhen: { field: 'access', equals: 'odp-service' },
      help: zh('仅 ODP SERVICE 路由使用，拼成 用户@SERVICE:服务名；不能与租户、集群混用。'),
    },
  ]
}

export interface OceanBaseIdentity {
  readonly access: OceanBaseAccess
  readonly route: OceanBaseRoute
  readonly host: string
  readonly port: number
  /** The exact username sent to OBServer or ODP. */
  readonly loginUser: string
  /** The account portion without tenant / cluster / SERVICE routing. */
  readonly baseUser: string
}

export interface OceanBaseIdentityResult {
  readonly identity?: OceanBaseIdentity
  readonly issues: ConnectionIssue[]
}

function textOf(options: JsonObject, key: string): string {
  const value = options[key]
  return typeof value === 'string' ? value.trim() : ''
}

function accessOf(options: JsonObject): OceanBaseAccess {
  const value = options.access
  return typeof value === 'string' && (ACCESS_VALUES as readonly string[]).includes(value)
    ? value as OceanBaseAccess
    : 'observer'
}

export function defaultPortForOceanBase(access: OceanBaseAccess): number {
  return access === 'observer' || access === 'raw-observer' ? 2881 : 2883
}

export function routeForOceanBase(access: OceanBaseAccess): OceanBaseRoute {
  return access === 'observer' || access === 'raw-observer' ? 'observer' : 'odp'
}

/** Strip `@tenant`, `#cluster` or a `cluster:tenant:` prefix to recover the database account. */
export function oceanBaseBaseUserOf(loginUser: string): string {
  const at = loginUser.indexOf('@')
  if (at >= 0) return loginUser.slice(0, at)
  if ((loginUser.match(/:/g)?.length ?? 0) >= 2) return loginUser.slice(loginUser.lastIndexOf(':') + 1)
  const colon = loginUser.indexOf(':')
  return colon >= 0 ? loginUser.slice(0, colon) : loginUser
}

/**
 * Resolve the exact login identifier and endpoint. The selected access mode is authoritative:
 * irrelevant stale fields are ignored instead of being combined accidentally.
 */
export function resolveOceanBaseIdentity(options: JsonObject): OceanBaseIdentityResult {
  const issues: ConnectionIssue[] = []
  const push = (path: string, message: string, code = 'invalid'): void => { issues.push({ path, message, code }) }
  const access = accessOf(options)
  if (options.access !== undefined && options.access !== null && !(ACCESS_VALUES as readonly string[]).includes(String(options.access))) {
    push('access', `Access must be one of: ${ACCESS_VALUES.join(', ')}.`)
  }

  const rawHost = options.host
  const host = typeof rawHost === 'string' ? rawHost.trim() : rawHost === undefined || rawHost === null ? 'localhost' : ''
  if (host === '') push('host', 'Host is required.')
  else if (CONTROL.test(host) || /\s/.test(host)) push('host', 'Host must not contain whitespace or control characters.')

  let port = defaultPortForOceanBase(access)
  const rawPort = options.port
  if (rawPort !== undefined && rawPort !== null && rawPort !== '') {
    const candidate = typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim()) ? Number(rawPort) : rawPort
    if (typeof candidate !== 'number' || !Number.isInteger(candidate) || candidate < 1 || candidate > 65_535) {
      push('port', 'Port must be an integer between 1 and 65535.')
    } else port = candidate
  }

  const user = textOf(options, 'user')
  if (user === '') push('user', 'User is required.', 'required')
  else if (CONTROL.test(user) || /\s/.test(user)) push('user', 'User must not contain whitespace or control characters.')

  const rawLogin = access === 'raw-observer' || access === 'raw-odp'
  let loginUser = user
  let baseUser = user
  if (!rawLogin) {
    if (user !== '' && (CONTROL.test(user) || !STRUCTURED_PART.test(user))) {
      push('user', 'A structured access mode expects the base user only; switch to a complete-login access mode for user@tenant forms.')
    }
    const tenant = textOf(options, 'tenant')
    const cluster = textOf(options, 'cluster')
    const service = textOf(options, 'service')
    if (access === 'observer') {
      if (tenant === '') push('tenant', 'Tenant is required for a direct OBServer connection.', 'required')
      else if (!STRUCTURED_PART.test(tenant)) push('tenant', 'Tenant must not contain @, #, :, whitespace or control characters.')
      loginUser = `${user}@${tenant}`
    } else if (access === 'odp-cluster') {
      if (tenant === '') push('tenant', 'Tenant is required for ODP cluster routing.', 'required')
      else if (!STRUCTURED_PART.test(tenant)) push('tenant', 'Tenant must not contain @, #, :, whitespace or control characters.')
      if (cluster === '') push('cluster', 'Cluster is required for ODP cluster routing.', 'required')
      else if (!STRUCTURED_PART.test(cluster)) push('cluster', 'Cluster must not contain @, #, :, whitespace or control characters.')
      loginUser = `${user}@${tenant}#${cluster}`
    } else {
      if (service === '') push('service', 'SERVICE name is required for ODP SERVICE routing.', 'required')
      else if (!STRUCTURED_PART.test(service)) push('service', 'SERVICE name must not contain @, #, :, whitespace or control characters.')
      loginUser = `${user}@SERVICE:${service}`
    }
    baseUser = user
  } else if (rawLogin && user !== '') {
    if (!COMPLETE_LOGIN.test(user)) push('user', 'A complete login name must not contain whitespace or control characters.')
    baseUser = oceanBaseBaseUserOf(user)
  }

  if (issues.length > 0) return { issues }
  return {
    identity: { access, route: routeForOceanBase(access), host, port, loginUser, baseUser },
    issues,
  }
}

/** Declarative validation and runtime resolution use the same authoritative rules. */
export function validateOceanBaseIdentity(options: JsonObject): ConnectionIssue[] {
  return resolveOceanBaseIdentity(options).issues
}
