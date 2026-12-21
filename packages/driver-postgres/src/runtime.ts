/** ProductRuntime: connection validation, pg.Client dialing and the stateless dialect/codec. */
import { Client } from 'pg'
import type { ConnectRequest, ConnectionDraft, ConnectionIssue, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { DriverError, JsonObject } from '@dsh-data-center/driver-sdk/wire'
import { closeClientQuietly, destroyClientStream } from './async-util.ts'
import type { PostgresClientConfig, PostgresClientFactory, PostgresClientLike, PostgresQueryResult } from './client.ts'
import { postgresQueryTypes, postgresValueCodec } from './codec.ts'
import { postgresDialect } from './dialect.ts'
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

type RaceOutcome<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error'; readonly error: unknown }

function raceDeadline<T>(work: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<RaceOutcome<T>> {
  return new Promise<RaceOutcome<T>>((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: RaceOutcome<T>): void => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = (): void => { finish({ kind: 'aborted' }) }
    if (signal.aborted) {
      work.catch(() => undefined)
      finish({ kind: 'aborted' })
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => { finish({ kind: 'timeout' }) }, Math.max(1, timeoutMs))
    work.then((value) => { finish({ kind: 'ok', value }) }, (error: unknown) => { finish({ kind: 'error', error }) })
  })
}

function connectTimeoutError(connectMs: number): DriverError {
  return makeDriverError('timeout', `Connecting to PostgreSQL timed out after ${connectMs} ms.`, { driverCode: 'DC_CONNECT_TIMEOUT', retryable: true })
}

async function setupQuery(
  client: PostgresClientLike, text: string, values: readonly unknown[], signal: AbortSignal, deadline: number,
): Promise<PostgresQueryResult> {
  const remaining = Math.max(1, deadline - Date.now())
  const outcome = await raceDeadline(client.query({
    text, values: [...values], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
  }), signal, remaining)
  if (outcome.kind === 'ok') return outcome.value
  if (outcome.kind === 'aborted') throw cancelledError()
  if (outcome.kind === 'timeout') throw makeDriverError('timeout', 'Connecting to PostgreSQL timed out while initializing the session.', { driverCode: 'DC_CONNECT_TIMEOUT', retryable: true })
  throw outcome.error
}

const defaultCreateClient: PostgresClientFactory = (config) => new Client({ ...config }) as unknown as PostgresClientLike

export function createPostgresProductRuntime(deps: PostgresRuntimeDeps = {}): ProductRuntime {
  const createClient = deps.createClient ?? defaultCreateClient
  const cancelTimeoutMs = deps.cancelTimeoutMs ?? 2000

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
      const outcome = await raceDeadline(connecting, request.signal, connectMs)
      if (outcome.kind !== 'ok') {
        connecting.then(() => { void closeClientQuietly(client, 100) }, () => undefined)
        if (outcome.kind === 'aborted') throw cancelledError()
        if (outcome.kind === 'timeout') throw connectTimeoutError(connectMs)
        throw outcome.error
      }
      const pidResult = await setupQuery(client, 'SELECT pg_backend_pid()', [], request.signal, deadline)
      const pid = Number(pidResult.rows[0]?.[0])
      if (!Number.isInteger(pid) || pid <= 0) throw makeDriverError('protocol', 'PostgreSQL did not return a backend PID.', { driverCode: 'DC_NO_BACKEND_PID', retryable: false })
      if (request.access === 'read-only') {
        await setupQuery(client, 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY', [], request.signal, deadline)
      }
      const createCancelClient = (): PostgresClientLike => createClient(
        clientConfig(values, request.secrets, Math.min(connectMs, cancelTimeoutMs), 'dsh-data-center-cancel'),
      )
      return new PostgresSession({
        client, pid, access: request.access, defaultNamespace: request.namespace, createCancelClient,
        ...(deps.cancelTimeoutMs === undefined ? {} : { cancelTimeoutMs: deps.cancelTimeoutMs }),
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
