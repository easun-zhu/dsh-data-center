/** ProductRuntime: connection validation, pg.Client dialing and the stateless dialect/codec. */
import { Client } from 'pg'
import type { ConnectRequest, ConnectionDraft, ConnectionIssue, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { JsonObject } from '@dsh-data-center/driver-sdk/wire'
import type { DriverFault } from '@dsh-data-center/driver-sdk/runtime'
import { raceAbort } from '@dsh-data-center/driver-sdk/runtime'
import { closeClientQuietly, destroyClientStream } from './async-util.ts'
import { CANCEL_TIMEOUT_MS, type PostgresClientConfig, type PostgresClientFactory, type PostgresClientLike, type PostgresQueryResult } from './client.ts'
import { postgresQueryTypes, postgresValueCodec } from './codec.ts'
import { postgresDialect, quoteIdentifier } from './dialect.ts'
import { cancelledError, classifyError, makeDriverError } from './errors.ts'
import { PRODUCT_ID } from './manifest.ts'
import { PostgresSession } from './session.ts'

export type SslMode = 'disabled' | 'prefer' | 'require'

export interface PostgresConnectionOptions {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly database: string
  readonly ssl: SslMode
}

export interface PostgresRuntimeDeps {
  /** Test seam: replaces `new pg.Client(config)`; never used in production code. */
  readonly createClient?: PostgresClientFactory
  readonly cancelTimeoutMs?: number
}

export function sslOption(mode: SslMode): false | true | { readonly rejectUnauthorized: boolean } {
  if (mode === 'disabled') return false
  if (mode === 'require') return true
  return { rejectUnauthorized: false }
}

export function parsePostgresOptions(
  options: JsonObject, secrets?: Readonly<Record<string, string>>,
): { readonly values?: PostgresConnectionOptions; readonly issues: ConnectionIssue[] } {
  const issues: ConnectionIssue[] = []
  const add = (path: string, message: string): void => { issues.push({ path, message, code: 'invalid' }) }
  let host = 'localhost'
  if (options.host !== undefined && options.host !== null) {
    if (typeof options.host !== 'string' || options.host.trim() === '') add('host', 'Host is required.')
    else host = options.host.trim()
  }
  let port = 5432
  if (options.port !== undefined && options.port !== null && options.port !== '') {
    const raw = options.port
    const numeric = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
    if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) add('port', 'Port must be an integer between 1 and 65535.')
    else port = numeric
  }
  const user = typeof options.user === 'string' ? options.user : ''
  if (user.trim() === '') add('user', 'User is required.')
  const database = typeof options.database === 'string' ? options.database : ''
  if (database.trim() === '') add('database', 'Database is required.')
  let ssl: SslMode = 'prefer'
  if (options.ssl !== undefined && options.ssl !== null) {
    if (options.ssl === 'disabled' || options.ssl === 'prefer' || options.ssl === 'require') ssl = options.ssl
    else add('ssl', 'SSL mode must be disabled, prefer or require.')
  }
  if (secrets?.password !== undefined && typeof secrets.password !== 'string') add('password', 'Password must be a string.')
  if (issues.length > 0) return { issues }
  return { values: { host, port, user, database, ssl }, issues }
}

function clientConfig(
  values: PostgresConnectionOptions, secrets: Readonly<Record<string, string>> | undefined,
  connectionTimeoutMillis: number, applicationName: string,
): PostgresClientConfig {
  const password = secrets?.password
  return {
    host: values.host, port: values.port, user: values.user, database: values.database,
    ...(password === undefined ? {} : { password }),
    ssl: sslOption(values.ssl), application_name: applicationName,
    connectionTimeoutMillis: Math.max(1, Math.min(connectionTimeoutMillis, 2_147_483_647)),
  }
}

function connectTimeoutError(connectMs: number): DriverFault {
  return makeDriverError('timeout', `Connecting to PostgreSQL timed out after ${connectMs} ms.`, { driverCode: 'DC_CONNECT_TIMEOUT', retryable: true })
}

/**
 * The server-side statement bound from `timeouts.statementMs`. `statement_timeout` is a signed 32-bit
 * millisecond GUC; a value it cannot hold (or 0 = disabled) leaves the Host's timer as the only bound.
 */
export function statementTimeoutMs(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 2_147_483_647 ? Math.trunc(value) : undefined
}

async function setupQuery(
  client: PostgresClientLike, text: string, values: readonly unknown[], signal: AbortSignal, deadline: number,
): Promise<PostgresQueryResult> {
  const remaining = Math.max(1, deadline - Date.now())
  return await raceAbort(client.query({
    text, values: [...values], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
  }), signal, {
    abortedError: () => cancelledError(),
    timeoutMs: remaining,
    timeoutError: () => makeDriverError('timeout', 'Connecting to PostgreSQL timed out while initializing the session.', { driverCode: 'DC_CONNECT_TIMEOUT', retryable: true }),
  })
}

const defaultCreateClient: PostgresClientFactory = (config) => new Client({ ...config }) as unknown as PostgresClientLike

export function createPostgresProductRuntime(deps: PostgresRuntimeDeps = {}): ProductRuntime {
  const createClient = deps.createClient ?? defaultCreateClient
  const cancelTimeoutMs = deps.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS

  const validateConnection = async (input: ConnectionDraft): Promise<ConnectionIssue[]> => {
    const issues: ConnectionIssue[] = []
    if (input.productId !== PRODUCT_ID) issues.push({ path: 'productId', message: `Unsupported PostgreSQL product "${input.productId}".`, code: 'invalid' })
    issues.push(...parsePostgresOptions(input.options, input.secrets).issues)
    return issues
  }

  const connect = async (request: ConnectRequest): Promise<DriverSession> => {
    if (request.signal.aborted) throw cancelledError()
    const parsed = parsePostgresOptions(request.options, request.secrets)
    if (parsed.values === undefined) {
      throw makeDriverError('unknown', `Invalid PostgreSQL connection options: ${parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`, { driverCode: 'DC_INVALID_OPTIONS', retryable: false })
    }
    const values = parsed.values
    const requestedConnectMs = Number.isFinite(request.timeouts.connectMs) && request.timeouts.connectMs > 0 ? request.timeouts.connectMs : 15000
    const connectMs = Math.max(1, Math.min(requestedConnectMs, 2_147_483_647))
    const client = createClient(clientConfig(values, request.secrets, connectMs, 'dsh-data-center'))
    client.on('error', () => undefined)
    const deadline = Date.now() + connectMs
    try {
      const connecting = Promise.resolve().then(() => client.connect())
      await raceAbort(connecting, request.signal, {
        abortedError: () => cancelledError(),
        timeoutMs: connectMs,
        timeoutError: () => connectTimeoutError(connectMs),
        // A client that finishes connecting after the caller stopped waiting must not stay open.
        onLate: () => { void closeClientQuietly(client, 100) },
      })
      const pidResult = await setupQuery(client, 'SELECT pg_backend_pid()', [], request.signal, deadline)
      const pid = Number(pidResult.rows[0]?.[0])
      if (!Number.isInteger(pid) || pid <= 0) throw makeDriverError('protocol', 'PostgreSQL did not return a backend PID.', { driverCode: 'DC_NO_BACKEND_PID', retryable: false })
      // Bound every statement on the server itself: a statement then ends even when the cancel path (a second
      // dial plus pg_cancel_backend) is slow or refused. A server that rejects the setting keeps the Host timer.
      let boundedStatementMs: number | undefined
      const statementMs = statementTimeoutMs(request.timeouts?.statementMs)
      if (statementMs !== undefined) {
        try {
          await setupQuery(client, `SET statement_timeout = ${statementMs}`, [], request.signal, deadline)
          boundedStatementMs = statementMs
        } catch (error) {
          const kind = classifyError(error).kind
          if (request.signal.aborted || kind === 'cancelled' || kind === 'timeout' || kind === 'disconnect' || kind === 'protocol') throw error
        }
      }
      if (request.access === 'read-only') {
        await setupQuery(client, 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY', [], request.signal, deadline)
      }
      // The target's schema is where unqualified names of a run resolve, as the catalog and the SQL tab show it.
      const schema = request.namespace[0]
      if (schema !== undefined && schema.trim() !== '') {
        await setupQuery(client, `SET search_path TO ${quoteIdentifier(schema)}`, [], request.signal, deadline)
      }
      const createCancelClient = (): PostgresClientLike => createClient(
        clientConfig(values, request.secrets, Math.min(connectMs, cancelTimeoutMs), 'dsh-data-center-cancel'),
      )
      return new PostgresSession({
        client, pid, access: request.access, defaultNamespace: request.namespace, createCancelClient,
        ...(deps.cancelTimeoutMs === undefined ? {} : { cancelTimeoutMs: deps.cancelTimeoutMs }),
        ...(boundedStatementMs === undefined ? {} : { statementTimeoutMs: boundedStatementMs }),
      })
    } catch (error) {
      destroyClientStream(client)
      await closeClientQuietly(client, 200)
      throw error
    }
  }

  return {
    validateConnection,
    connect,
    dialect: postgresDialect,
    valueCodec: postgresValueCodec,
    classifyError,
  }
}
