/**
 * The ProductRuntime of one JDBC driver configuration: validates the connection form, opens a
 * session on the configuration's JVM group (`open` frame with the rendered URL and properties)
 * and classifies failures through the preset's table. Importing this module touches no Java: the
 * first `connect` starts the JVM through the `JvmManager`.
 */
import { randomUUID } from 'node:crypto'
import type { ConnectionDraft, ConnectionIssue, ConnectRequest, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { DriverFault, SidecarReplyError } from '@dsh-data-center/driver-sdk/runtime'
import type { DriverManifest, JdbcDriverConfig, JdbcProviderContext, JsonObject } from '@dsh-data-center/driver-sdk/wire'
import type { OpenReply } from './protocol.ts'
import { JdbcSession } from './session.ts'
import { classifyJdbcError } from './errors.ts'
import { bindJdbcSql, dialectFor, renderJdbcUrl } from './dialect.ts'
import { jdbcValueCodec } from './values.ts'
import { createGenericCatalogFacet } from './catalog-generic.ts'
import { metadata } from './facets-shared.ts'
import { query } from './facets-shared.ts'
import {
  mysqlCurrentConnectionId, mysqlFacets, oracleFacets, oracleSelfSid, postgresFacets, postgresCurrentPid, type QueryPort,
} from './adapters.ts'
import type { JdbcPreset } from './presets.ts'
import { isOceanBasePreset, reuseOf, streamingFor, withStreamingProperties } from './presets.ts'
import type { JvmGroup, JvmManager } from './jvm.ts'
import type { DriverSessionFacets } from '@dsh-data-center/driver-sdk/runtime'
import { oceanBaseBaseUserOf as sharedOceanBaseBaseUserOf, resolveOceanBaseIdentity, validateOceanBaseIdentity } from '@dsh-data-center/database-kit/oceanbase'
import { currentSchemaStatement, ORACLE_PROFILES, upperCasedSchema } from '@dsh-data-center/database-kit/oracle'

export interface JdbcRuntimeDeps {
  readonly manager: JvmManager
  readonly context: JdbcProviderContext
  /** The pack's manifest; the session derives its feature states from it so the two cannot drift. */
  readonly manifest: DriverManifest
}

function text(options: JsonObject, key: string): string {
  const value = options[key]
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/** The `properties` field: a key/value map, or the `k=v` lines the key/value control may send. */
export function propertiesOf(raw: unknown): Record<string, string> {
  const properties: Record<string, string> = {}
  if (typeof raw === 'string') {
    for (const line of raw.split(/\r?\n/)) {
      const equals = line.indexOf('=')
      if (equals <= 0) continue
      properties[line.slice(0, equals).trim()] = line.slice(equals + 1).trim()
    }
    return properties
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') properties[key] = String(value)
  }
  return properties
}

/**
 * The effective OceanBase username. OceanBase Connector/J encodes tenant, cluster and SERVICE
 * routing in the username (`user@tenant#cluster`, `user@SERVICE:name`); a username that already
 * contains those separators is an advanced form and is passed through untouched.
 */
export function oceanBaseUserOf(options: JsonObject): string {
  return resolveOceanBaseIdentity(options).identity?.loginUser ?? ''
}

/** The login user without its tenant / cluster / SERVICE suffix; Oracle mode's default schema falls back to it. */
export function oceanBaseBaseUserOf(user: string): string {
  return sharedOceanBaseBaseUserOf(user)
}

function validate(preset: JdbcPreset, config: JdbcDriverConfig, options: JsonObject): ConnectionIssue[] {
  const issues: ConnectionIssue[] = []
  const template = config.urlTemplate
  if (template.includes('{host}') && text(options, 'host') === '') issues.push({ path: 'host', message: 'Host is required.', code: 'required' })
  if (template.includes('{port}') && !isOceanBasePreset(preset)) {
    const port = text(options, 'port') || (config.defaultPort === undefined ? '' : String(config.defaultPort))
    const numeric = Number(port)
    if (port === '' || !Number.isInteger(numeric) || numeric < 1 || numeric > 65_535) issues.push({ path: 'port', message: 'Port must be an integer between 1 and 65535.', code: 'invalid' })
  }
  if (template.includes('{database}') && preset.databaseOptional !== true && text(options, 'database') === '') issues.push({ path: 'database', message: 'Database is required.', code: 'required' })
  if (template.includes('{service}') && text(options, 'service') === '') issues.push({ path: 'service', message: 'Service name is required.', code: 'required' })
  if (template.includes('{user}') && text(options, 'user') === '') issues.push({ path: 'user', message: 'User is required by the URL template.', code: 'required' })
  if (isOceanBasePreset(preset)) {
    const access = validateOceanBaseIdentity(options)
    const seen = new Set(issues.map((issue) => `${issue.path}\u0000${issue.message}`))
    for (const issue of access) {
      const key = `${issue.path}\u0000${issue.message}`
      if (!seen.has(key)) { seen.add(key); issues.push(issue) }
    }
  }
  if (preset.propertyAllowlist.length > 0) {
    for (const key of Object.keys(propertiesOf(options['properties']))) {
      if (!preset.propertyAllowlist.includes(key)) issues.push({ path: 'properties', message: `Connection property "${key}" is not in the preset's allowlist.`, code: 'not-allowed' })
    }
  }
  return issues
}

/** MySQL's escape and quote rules are session state; no safety classifier may guess them. */
async function mysqlSqlModeOf(port: QueryPort, signal: AbortSignal): Promise<string> {
  try {
    const reply = await port.query('SELECT @@sql_mode AS sql_mode', [], { maxRows: 1, signal })
    const value = reply.rows[0]?.[0]
    if (typeof value === 'string') return value
    throw new DriverFault('protocol', 'MySQL did not return a text @@sql_mode value.', {
      driverCode: 'DC_MYSQL_SQL_MODE_UNKNOWN', retryable: false,
    })
  } catch (error) {
    if (error instanceof DriverFault && error.driverCode === 'DC_MYSQL_SQL_MODE_UNKNOWN') throw error
    throw new DriverFault('protocol', 'The MySQL JDBC session sql_mode could not be read; reconnect before continuing.', {
      driverCode: 'DC_MYSQL_SQL_MODE_UNKNOWN', retryable: false, cause: error,
    })
  }
}

/**
 * Establishes the Oracle-compatible text formats before any user or catalog query runs. JDBC
 * exposes DATE / TIMESTAMP through getString, so without this the text depends on the account's
 * NLS defaults. OceanBase Oracle tolerates an individual ALTER that the tenant rejects;
 * transport, authentication and permission failures still abort.
 */
async function setupOracleSession(port: QueryPort, preset: JdbcPreset, signal: AbortSignal): Promise<void> {
  if (preset.reuse !== 'oracle') return
  const profile = ORACLE_PROFILES[preset.id === 'oceanbase-oracle' ? 'oceanbase-oracle' : 'oracle']
  for (const sql of profile.nlsSetup) {
    try {
      await port.query(sql, [], { signal, command: true })
    } catch (error) {
      if (signal.aborted || !profile.nlsSetupTolerant) throw error
      const kind = classifyJdbcError(error, preset.id).kind
      if (kind === 'syntax' || kind === 'unsupported' || kind === 'data' || kind === 'not-found') continue
      throw error
    }
  }
}

/**
 * Oracle JDBC does not carry the schema in its URL (the path is the service name). Apply the
 * selected namespace with CURRENT_SCHEMA and retry the dictionary's upper-case spelling when
 * Oracle answers ORA-01435, matching the native Oracle connection. OceanBase Oracle instead opens
 * the schema through the Connector/J URL path and never reaches this helper.
 */
export async function applyJdbcOracleSchema(port: QueryPort, schema: string, signal: AbortSignal): Promise<string> {
  const attempt = async (name: string): Promise<void> => {
    await port.query(currentSchemaStatement(name), [], { signal, command: true })
  }
  try {
    await attempt(schema)
    return schema
  } catch (error) {
    const upper = upperCasedSchema(schema)
    const vendor = error instanceof SidecarReplyError ? (error.reply as { vendorCode?: unknown }).vendorCode : undefined
    if (signal.aborted || upper === undefined || vendor !== 1435) throw error
    await attempt(upper)
    return upper
  }
}

/** The schema the account resolves to when the connection did not select one. */
async function oracleCurrentSchemaOf(port: QueryPort, signal: AbortSignal): Promise<string | undefined> {
  try {
    const reply = await port.query("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS schema_name FROM dual", [], { maxRows: 1, signal })
    const value = reply.rows[0]?.[0]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  } catch (error) {
    if (signal.aborted) throw error
    const kind = classifyJdbcError(error, 'oracle').kind
    if (kind === 'disconnect' || kind === 'protocol') throw error
    return undefined
  }
}

export function createJdbcRuntime(config: JdbcDriverConfig, preset: JdbcPreset, deps: JdbcRuntimeDeps): ProductRuntime {
  return {
    async validateConnection(input: ConnectionDraft): Promise<ConnectionIssue[]> {
      return validate(preset, config, input.options)
    },

    async connect(request: ConnectRequest) {
      const issues = validate(preset, config, request.options)
      if (issues.length > 0) throw new DriverFault('data', `The connection is incomplete: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`, { driverCode: 'DC_JDBC_CONNECTION_INVALID' })
      const group = await deps.manager.acquire(config, deps.context.javaSettings())
      const rawUser = text(request.options, 'user')
      const oceanbaseIdentity = isOceanBasePreset(preset) ? resolveOceanBaseIdentity(request.options).identity : undefined
      if (isOceanBasePreset(preset) && oceanbaseIdentity === undefined) {
        throw new DriverFault('data', 'OceanBase login routing could not be resolved.', { driverCode: 'DC_OCEANBASE_CONNECTION_INVALID' })
      }
      const user = oceanbaseIdentity?.loginUser ?? rawUser
      const baseUser = oceanbaseIdentity?.baseUser ?? rawUser
      const namespace = request.namespace?.[0]
      // MySQL's database and OceanBase Oracle mode's schema are selectable per target: the
      // namespace picked in the toolbar opens that database / schema on a fresh session. With
      // neither selected nor configured, MySQL stays at the server level and OceanBase uses its
      // login default. PostgreSQL's namespace is beside the database and never enters its URL.
      const namespaceSelectsDatabase = preset.namespaceIsDatabase === true || preset.id === 'oceanbase-oracle'
      const database = namespaceSelectsDatabase && namespace !== undefined && namespace !== ''
        ? namespace
        : text(request.options, 'database')
      const url = renderJdbcUrl(config.urlTemplate, {
        host: text(request.options, 'host') || 'localhost',
        port: oceanbaseIdentity?.port ?? (Number(text(request.options, 'port') || config.defaultPort || 0) || undefined),
        database,
        service: text(request.options, 'service'),
        user,
      })
      const streaming = streamingFor(preset, config.driverClass)
      const properties = withStreamingProperties(
        streaming,
        { ...config.properties, ...propertiesOf(request.options['properties']) },
        url,
      )
      // One ConnectionResolver target has several physical leases at once: the pinned browse
      // session, capability probes, runs, transactions and explicit-namespace catalog reads.
      // Every open needs its own bridge identity; reusing connectionId made closing a probe close
      // the live browse pin as well ("unknown sessionId" on the next catalog read).
      const sessionId = `${request.driverId}:${request.connectionId}:${randomUUID()}`
      let open: OpenReply
      try {
        open = await group.client.request({
          kind: 'open', sessionId, url, ...(user === '' ? {} : { user }), password: request.secrets['password'] ?? undefined,
          properties, readOnly: request.access === 'read-only',
        }, {
          signal: request.signal,
          timeoutMs: Math.max(1_000, request.timeouts.connectMs),
          onAbort: (requestId) => {
            // A connect may block inside a third-party driver. Tell the bridge to abandon exactly
            // this attempt; if connect() later succeeds, the bridge closes that connection.
            void group.client.request({ kind: 'cancel', sessionId, opId: requestId }, { timeoutMs: 2_000 }).catch(() => undefined)
          },
        }) as unknown as OpenReply
      } catch (error) {
        // A refused connection must not leave a half-open session on the bridge.
        await group.client.request({ kind: 'close', sessionId }, { timeoutMs: 2_000 }).catch(() => undefined)
        throw error instanceof SidecarReplyError
          ? new DriverFault(classifyJdbcError(error, preset.id).kind, error.message, { driverCode: (error.reply.className as string | undefined) ?? 'DC_JDBC_CONNECT', ...(typeof error.reply.sqlState === 'string' ? { sqlState: error.reply.sqlState } : {}), cause: error })
          : error
      }
      deps.manager.sessionOpened(group, config.id)
      try {
        const port: QueryPort = {
          query: (sql, params, options) => {
            const bound = bindJdbcSql(sql, params, preset)
            return query(group.client, sessionId, bound.sql, bound.params, {
              maxRows: options?.maxRows, signal: options?.signal, ...(options?.command === true ? { command: true } : {}),
            })
          },
        }
        const mysqlSqlMode = preset.reuse === 'mysql' ? await mysqlSqlModeOf(port, request.signal) : undefined
        await setupOracleSession(port, preset, request.signal)
        // Oracle's schema is session state, not a URL database: apply the target namespace (or the
        // connection's default schema) with CURRENT_SCHEMA before any catalog or user query runs.
        const oracleSchemaPromise = preset.id === 'oracle'
          ? (() => {
              const wanted = (namespace !== undefined && namespace !== '' ? namespace : text(request.options, 'schema')).trim()
              return wanted === '' ? oracleCurrentSchemaOf(port, request.signal) : applyJdbcOracleSchema(port, wanted, request.signal)
            })()
          : undefined
        const appliedOracleSchema = oracleSchemaPromise === undefined ? undefined : await oracleSchemaPromise
        // PostgreSQL's target schema is where unqualified names resolve, exactly as in the native
        // pack: set the session search_path before any user statement runs.
        const postgresSchema = preset.id === 'postgresql'
          ? (namespace !== undefined && namespace !== '' ? namespace : text(request.options, 'schema'))
          : undefined
        if (postgresSchema !== undefined && postgresSchema !== '') {
          await query(group.client, sessionId, `SET search_path TO ${dialectFor(preset).quoteIdentifier(postgresSchema)}`, [], {
            signal: request.signal, command: true,
          })
        }
        const defaultSchema = preset.namespaceIsDatabase === true
          ? database || text(request.options, 'schema') || undefined
          : preset.id === 'oracle'
            ? appliedOracleSchema ?? (text(request.options, 'schema') || baseUser.toUpperCase() || undefined)
            : text(request.options, 'schema') || database || (preset.id === 'oceanbase-oracle' ? baseUser.toUpperCase() : baseUser) || undefined
        const effectiveNamespace = postgresSchema === undefined ? request.namespace : (postgresSchema === '' ? [] : [postgresSchema])
        return new JdbcSession({
          group, sessionId, config, preset, manifest: deps.manifest, open, access: request.access, streaming,
          statementTimeoutMs: request.timeouts.statementMs, defaultSchema,
          ...(mysqlSqlMode === undefined ? {} : { mysqlSqlMode }),
          facets: await facetsFor(preset, port, group.client, sessionId, defaultSchema, effectiveNamespace),
          release: () => deps.manager.sessionClosed(group, config.id),
        })
      } catch (error) {
        await group.client.request({ kind: 'close', sessionId }, { timeoutMs: 2_000 }).catch(() => undefined)
        await deps.manager.sessionClosed(group, config.id).catch(() => undefined)
        throw error
      }
    },

    valueCodec: jdbcValueCodec,
    classifyError: (error: unknown) => classifyJdbcError(error, preset.id),
  }
}

/**
 * The facets of a preset: the native pack's catalog / planner / sessions / edit when it reuses one
 * (PostgreSQL, Oracle), the DatabaseMetaData catalog otherwise; a native facet that fails to come
 * up (an old server, a missing system view) degrades to the generic catalog rather than failing the connection.
 */
async function facetsFor(preset: JdbcPreset, port: QueryPort, client: JvmGroup['client'], sessionId: string, defaultSchema: string | undefined, namespace: readonly string[]): Promise<Partial<DriverSessionFacets>> {
  const generic = (): DriverSessionFacets['catalog'] => createGenericCatalogFacet({ metadata: (request, signal) => metadata(client, sessionId, request, signal), defaultSchema: () => defaultSchema })
  if (!reuseOf(preset)) return { catalog: generic() }
  try {
    if (preset.id === 'postgresql') {
      const currentPid = await postgresCurrentPid(port)
      const native = postgresFacets(port, { defaultNamespace: namespace, currentPid })
      return { catalog: native.catalog, planner: native.planner, sessions: native.sessions }
    }
    if (preset.reuse === 'mysql') {
      const selfId = await mysqlCurrentConnectionId(port)
      const native = mysqlFacets(port, {
        ...(defaultSchema === undefined ? {} : { defaultDatabase: defaultSchema }),
        ...(selfId === undefined ? {} : { selfId }),
      })
      return { catalog: native.catalog, planner: native.planner, sessions: native.sessions, edit: native.edit ?? undefined }
    }
    const selfSid = await oracleSelfSid(port)
    const native = oracleFacets(port, {
      defaultSchema: defaultSchema ?? '', selfSid,
      ...(preset.id === 'oceanbase-oracle' ? { profile: 'oceanbase-oracle' as const } : {}),
    })
    return {
      catalog: native.catalog, planner: native.planner, sessions: native.sessions,
      ...(native.edit === undefined ? {} : { edit: native.edit }),
    }
  } catch (error) {
    return { catalog: generic() }
  }
}
