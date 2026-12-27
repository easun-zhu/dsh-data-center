/**
 * ProductRuntime: connection validation, pg.Client dialing (with the `prefer` TLS fallback) and the
 * stateless codec / classifier.
 */
import { readFileSync } from 'node:fs'
import { Client } from 'pg'
import type { ConnectRequest, ConnectionDraft, ConnectionIssue, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { JsonObject } from '@dsh-data-center/driver-sdk/wire'
import type { DriverFault } from '@dsh-data-center/driver-sdk/runtime'
import { raceAbort } from '@dsh-data-center/driver-sdk/runtime'
import { closeClientQuietly, destroyClientStream } from './async-util.ts'
import { CANCEL_TIMEOUT_MS, type PostgresClientConfig, type PostgresClientFactory, type PostgresClientLike, type PostgresQueryResult, type PostgresSslOptions } from './client.ts'
import { postgresValueCodec } from './codec.ts'
import { postgresQueryTypes } from './pg-types.ts'
import { quoteIdentifier } from './dialect.ts'
import { cancelledError, classifyError, isTlsFailure, makeDriverError } from './errors.ts'
import { PRODUCT_ID, SSL_MODES, type SslModeId } from './manifest.ts'
import { PostgresSession } from './session.ts'

/**
 * TLS modes with libpq's meaning: `disabled` never negotiates TLS; `prefer` asks for TLS without
 * certificate verification and falls back to plaintext once when TLS cannot be established;
 * `require` mandates TLS without verifying the certificate; `verify-full` verifies the certificate
 * chain (a custom CA when `sslCa` is given, else the system store) and the host name.
 */
export type SslMode = SslModeId

/** PEM material read from the user's files; absent entries leave pg's defaults. */
export interface PostgresTlsFiles {
  readonly ca?: string
  readonly cert?: string
  readonly key?: string
}

export interface PostgresConnectionOptions {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly database: string
  /** Connection-default namespace; Host also resolves it from `options.schema` into ConnectRequest.namespace. */
  readonly schema?: string
  readonly ssl: SslMode
  /** File paths from the connection form; read at connect time. */
  readonly sslCa?: string
  readonly sslCert?: string
  readonly sslKey?: string
}

export interface PostgresRuntimeDeps {
  /** Test seam: replaces `new pg.Client(config)`; never used in production code. */
  readonly createClient?: PostgresClientFactory
  readonly cancelTimeoutMs?: number
  /** Test seam: makes the `prefer` fallback instant. */
  readonly preferFallbackDelayMs?: number
}

/**
 * The pg `ssl` option of one mode. Without files the shape is exactly what the earlier driver
 * passed (`false`, or `{ rejectUnauthorized }`), so the Client config stays comparable.
 */
export function sslOption(mode: SslMode, files: PostgresTlsFiles = {}): false | PostgresSslOptions {
  if (mode === 'disabled') return false
  const rejectUnauthorized = mode === 'verify-full'
  if (files.ca === undefined && files.cert === undefined && files.key === undefined) return { rejectUnauthorized }
  return { rejectUnauthorized, ...(files.ca === undefined ? {} : { ca: files.ca }), ...(files.cert === undefined ? {} : { cert: files.cert }), ...(files.key === undefined ? {} : { key: files.key }) }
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
  let schema: string | undefined
  if (options.schema !== undefined && options.schema !== null) {
    if (typeof options.schema !== 'string') add('schema', 'Schema must be a string.')
    else if (options.schema.trim() !== '') schema = options.schema.trim()
  }
  let ssl: SslMode = 'verify-full'
  if (options.ssl !== undefined && options.ssl !== null) {
    if (typeof options.ssl === 'string' && (SSL_MODES as readonly string[]).includes(options.ssl)) ssl = options.ssl as SslMode
    else add('ssl', 'SSL mode must be disabled, prefer, require or verify-full.')
  }
  const pathField = (key: 'sslCa' | 'sslCert' | 'sslKey', label: string): string | undefined => {
    const raw = options[key]
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string') { add(key, `${label} must be a file path.`); return undefined }
    if (raw.trim() === '') return undefined
    return raw.trim()
  }
  const sslCa = pathField('sslCa', 'CA certificate')
  const sslCert = pathField('sslCert', 'Client certificate')
  const sslKey = pathField('sslKey', 'Client key')
  if (secrets?.password !== undefined && typeof secrets.password !== 'string') add('password', 'Password must be a string.')
  if (issues.length > 0) return { issues }
  return {
    values: {
      host, port, user, database, ssl, ...(schema === undefined ? {} : { schema }),
      ...(sslCa === undefined ? {} : { sslCa }), ...(sslCert === undefined ? {} : { sslCert }), ...(sslKey === undefined ? {} : { sslKey }),
    }, issues,
  }
}

/** PEM text of a TLS file; an unreadable file is a configuration fault naming the field. */
export function readTlsFile(path: string, field: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw makeDriverError('unsupported', `Cannot read the ${field} file "${path}": ${error instanceof Error ? error.message : String(error)}`, { driverCode: 'DC_TLS_FILE', retryable: false })
  }
}

function tlsFilesOf(values: PostgresConnectionOptions): PostgresTlsFiles {
  return {
    ...(values.sslCa === undefined ? {} : { ca: readTlsFile(values.sslCa, 'sslCa') }),
    ...(values.sslCert === undefined ? {} : { cert: readTlsFile(values.sslCert, 'sslCert') }),
    ...(values.sslKey === undefined ? {} : { key: readTlsFile(values.sslKey, 'sslKey') }),
  }
}

function clientConfig(
  values: PostgresConnectionOptions, secrets: Readonly<Record<string, string>> | undefined,
  connectionTimeoutMillis: number, applicationName: string, files?: PostgresTlsFiles,
  forcePlaintext = false,
): PostgresClientConfig {
  const password = secrets?.password
  return {
    host: values.host, port: values.port, user: values.user, database: values.database,
    ...(password === undefined ? {} : { password }),
    ssl: forcePlaintext ? false : sslOption(values.ssl, files), application_name: applicationName,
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

/** One dial under the connect deadline; a client that finishes connecting after the caller stopped waiting is closed. */
async function dial(client: PostgresClientLike, connectMs: number, deadline: number, signal: AbortSignal): Promise<void> {
  const remaining = Math.max(1, deadline - Date.now())
  const connecting = Promise.resolve().then(() => client.connect())
  try {
    await raceAbort(connecting, signal, {
      abortedError: () => cancelledError(),
      timeoutMs: remaining,
      timeoutError: () => connectTimeoutError(connectMs),
      onLate: () => { void closeClientQuietly(client, 100) },
    })
  } catch (error) {
    // The caller owns the client and its cleanup; a dial that finishes after the caller stopped
    // waiting is closed by `onLate`.
    throw error
  }
}

const defaultCreateClient: PostgresClientFactory = (config) => new Client({ ...config }) as unknown as PostgresClientLike

export function createPostgresProductRuntime(deps: PostgresRuntimeDeps = {}): ProductRuntime {
  const createClient = deps.createClient ?? defaultCreateClient
  const cancelTimeoutMs = deps.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS
  const preferFallbackDelayMs = deps.preferFallbackDelayMs ?? 0

  const validateConnection = async (input: ConnectionDraft): Promise<ConnectionIssue[]> => {
    const issues: ConnectionIssue[] = []
    if (input.productId !== PRODUCT_ID) issues.push({ path: 'productId', message: `Unsupported PostgreSQL product "${input.productId}".`, code: 'invalid' })
    const parsed = parsePostgresOptions(input.options, input.secrets)
    issues.push(...parsed.issues)
    // A TLS file that cannot be read now cannot be read at connect time either.
    for (const [field, label] of [['sslCa', 'CA certificate'], ['sslCert', 'Client certificate'], ['sslKey', 'Client key']] as const) {
      const path = parsed.values?.[field]
      if (path === undefined) continue
      try { readFileSync(path, 'utf8') } catch (error) {
        issues.push({ path: field, message: `${label} file "${path}" cannot be read: ${error instanceof Error ? error.message : String(error)}`, code: 'not-found' })
      }
    }
    return issues
  }

  const connect = async (request: ConnectRequest): Promise<DriverSession> => {
    if (request.signal.aborted) throw cancelledError()
    const parsed = parsePostgresOptions(request.options, request.secrets)
    if (parsed.values === undefined) {
      throw makeDriverError('unknown', `Invalid PostgreSQL connection options: ${parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`, { driverCode: 'DC_INVALID_OPTIONS', retryable: false })
    }
    const values = parsed.values
    const files = tlsFilesOf(values)
    const requestedConnectMs = Number.isFinite(request.timeouts.connectMs) && request.timeouts.connectMs > 0 ? request.timeouts.connectMs : 15000
    const connectMs = Math.max(1, Math.min(requestedConnectMs, 2_147_483_647))
    const deadline = Date.now() + connectMs
    const build = (tls: boolean): PostgresClientLike => {
      const client = createClient(clientConfig(values, request.secrets, connectMs, 'dsh-data-center', tls ? files : undefined))
      client.on('error', () => undefined)
      return client
    }
    // `prefer`: TLS first; a TLS failure that is not an authentication or network refusal means the
    // server has no TLS, and one plaintext retry is exactly what libpq does.
    let client = build(values.ssl !== 'disabled')
    // The transport actually in use after a `prefer` fallback. Auxiliary connections (cancel,
    // metadata) must use the same one or they would retry TLS against a plaintext-only server.
    let plaintext = values.ssl === 'disabled'
    try {
      try {
        await dial(client, connectMs, deadline, request.signal)
      } catch (error) {
        const tlsRefused = values.ssl === 'prefer' && isTlsFailure(error)
        if (!tlsRefused) throw error
        if (preferFallbackDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, preferFallbackDelayMs))
        destroyClientStream(client)
        await closeClientQuietly(client, 200)
        if (Date.now() >= deadline) throw connectTimeoutError(connectMs)
        client = createClient(clientConfig(values, request.secrets, connectMs, 'dsh-data-center', undefined, true))
        client.on('error', () => undefined)
        plaintext = true
        await dial(client, connectMs, deadline, request.signal)
      }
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
      // The authoring profile and literal renderer are standard-conforming. Make that true of the
      // session even when the server / role default is `off` (the user can still change it later;
      // the session dialect then follows the explicit SET/RESET).
      await setupQuery(client, 'SET standard_conforming_strings = on', [], request.signal, deadline)
      // Temporal CellValues are pinned to ISO 8601 / PostgreSQL interval text; do not let a role or
      // database DateStyle/IntervalStyle default change the wire spelling under the codec.
      await setupQuery(client, "SET DateStyle = 'ISO, MDY'", [], request.signal, deadline)
      await setupQuery(client, "SET IntervalStyle = 'postgres'", [], request.signal, deadline)
      if (request.access === 'read-only') {
        await setupQuery(client, 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY', [], request.signal, deadline)
      }
      // The target's schema is where unqualified names of a run resolve, as the catalog and the SQL tab show it.
      // Host puts the connection default (options.schema) into request.namespace; the fallback covers direct
      // runtime users that only pass the connection options.
      const namespace = request.namespace.length > 0 ? request.namespace : (values.schema === undefined ? [] : [values.schema])
      const schema = namespace[0]
      if (schema !== undefined && schema.trim() !== '') {
        await setupQuery(client, `SET search_path TO ${quoteIdentifier(schema)}`, [], request.signal, deadline)
      }
      const auxFiles = plaintext ? undefined : files
      const createAuxClient = (applicationName: string): PostgresClientLike => {
        const aux = createClient(clientConfig(values, request.secrets, Math.min(connectMs, cancelTimeoutMs), applicationName, auxFiles, plaintext))
        aux.on('error', () => undefined)
        return aux
      }
      const createCancelClient = (): PostgresClientLike => createAuxClient('dsh-data-center-cancel')
      return new PostgresSession({
        client, pid, access: request.access, defaultNamespace: namespace, createCancelClient,
        createLookupClient: () => createAuxClient('dsh-data-center-metadata'),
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
    valueCodec: postgresValueCodec,
    classifyError,
  }
}
