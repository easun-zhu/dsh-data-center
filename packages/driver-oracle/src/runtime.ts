import type { ConnectionDraft, ConnectionIssue, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { raceAbort } from '@dsh-data-center/driver-sdk/runtime'
import type { OraConnection, OracleModule } from './oracledb-types.ts'
import { oracle as oracledb } from './oracledb.ts'
import { connectStringFor, readOracleConfig, tlsProtocols, validateOracleConnection, type OracleConnectionConfig } from './config.ts'
import {
  classifyOracleError, currentSchemaStatement, fault, isMissingSchemaError, oracleValueCodec, oraNumber, profileOf, upperCasedSchema,
  type OracleProfile,
} from '@dsh-data-center/database-kit/oracle'
import { OracleSession } from './session.ts'

function connectTimeoutMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.trunc(value)) : 15_000
}

/**
 * The per-call bound from `timeouts.statementMs`, applied through node-oracledb's `callTimeout` (each
 * round trip, so a cursor is bounded per batch). 0 or a non-positive value leaves the Host's timer as
 * the only bound.
 */
function statementTimeoutMs(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
}

export interface OracleRuntimeDeps {
  /** Test seam: replaces `oracledb.getConnection`; never used in production code. */
  readonly getConnection?: OracleModule['getConnection']
}

/** Resolves the physical connection, committing to close a connection that arrives after abort/timeout. */
async function openOnce(getConnection: OracleModule['getConnection'], config: OracleConnectionConfig, protocol: 'tcp' | 'tcps' | 'try', timeoutMs: number, signal: AbortSignal): Promise<OraConnection> {
  const protocols: readonly ('tcp' | 'tcps')[] = protocol === 'try' ? tlsProtocols(config.tls) : [protocol]
  let lastError: unknown
  for (let index = 0; index < protocols.length; index += 1) {
    if (signal.aborted) throw fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.')
    try {
      return await connectAttempt(getConnection, config, protocols[index]!, timeoutMs, signal)
    } catch (error) {
      lastError = error
      if (signal.aborted) throw error
      if (index === protocols.length - 1) break
      const num = oraNumber(error)
      // Credentials reached a live server: falling back to another transport would only mask it.
      if (num !== undefined && [1017, 28000, 28001, 28002, 28003].includes(num)) break
    }
  }
  throw lastError
}

function connectAttempt(getConnection: OracleModule['getConnection'], config: OracleConnectionConfig, protocol: 'tcp' | 'tcps', timeoutMs: number, signal: AbortSignal): Promise<OraConnection> {
  const pending = getConnection({
    user: config.user,
    ...(config.password === undefined ? {} : { password: config.password }),
    connectString: connectStringFor(config, protocol),
    connectTimeout: timeoutMs,
  })
  // The dial is never abandoned: a connection that still arrives after the caller stopped waiting is closed.
  return raceAbort(pending, signal, {
    abortedError: () => fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.'),
    timeoutMs,
    timeoutError: () => fault('timeout', 'DC-CONNECT-TIMEOUT', `Connecting timed out after ${timeoutMs} ms.`),
    onLate: (settled) => { if (settled.ok) void settled.value.close().catch(() => undefined) },
  })
}

/**
 * A session-level statement of the connect handshake (NLS formats, CURRENT_SCHEMA). Every one is
 * cancellable and bounded by the connect timeout: `raceAbort` stops waiting on the signal or the
 * deadline while the caller closes a connection whose handshake did not finish.
 */
async function sessionStatement(conn: OraConnection, sql: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
  await raceAbort(conn.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT }), signal, {
    abortedError: () => fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.'),
    timeoutMs,
    timeoutError: () => fault('timeout', 'DC-CONNECT-TIMEOUT', `Connecting timed out after ${timeoutMs} ms.`),
  })
}

/**
 * `ALTER SESSION SET CURRENT_SCHEMA`, retried with the dictionary's upper-case spelling of the
 * schema when the server says the user does not exist (ORA-01435). Returns the spelling that
 * took effect: binds compare case-sensitively, so the catalog must use the one the server knows.
 */
export async function applyCurrentSchema(conn: OraConnection, schema: string, timeoutMs: number, signal: AbortSignal): Promise<string> {
  try {
    await sessionStatement(conn, currentSchemaStatement(schema), timeoutMs, signal)
    return schema
  } catch (error) {
    const upper = upperCasedSchema(schema)
    if (signal.aborted || !isMissingSchemaError(error) || upper === undefined) throw classifyOracleError(error)
    try {
      await sessionStatement(conn, currentSchemaStatement(upper), timeoutMs, signal)
      return upper
    } catch (retryError) {
      throw classifyOracleError(retryError)
    }
  }
}

async function probeCurrentSchema(conn: OraConnection, timeoutMs: number, signal: AbortSignal): Promise<{ schema?: string; sid?: number }> {
  try {
    const result = await raceAbort(conn.execute(
      "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS schema_name, SYS_CONTEXT('USERENV', 'SID') AS sid FROM dual",
      [], { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 1 },
    ), signal, { timeoutMs, timeoutError: () => fault('timeout', 'DC-CONNECT-TIMEOUT', `Connecting timed out after ${timeoutMs} ms.`) })
    const row = (result.rows?.[0] ?? {}) as Record<string, unknown>
    const schema = row.schema_name ?? row.SCHEMA_NAME
    const sid = row.sid ?? row.SID
    return {
      ...(typeof schema === 'string' && schema !== '' ? { schema } : {}),
      ...(sid !== undefined && sid !== null && Number.isFinite(Number(sid)) ? { sid: Number(sid) } : {}),
    }
  } catch (error) {
    if (signal.aborted) throw error
    const classified = classifyOracleError(error)
    if (classified.kind === 'disconnect' || classified.kind === 'protocol') throw classified
    return {}
  }
}

async function setupConnection(conn: OraConnection, profile: OracleProfile, timeoutMs: number, signal: AbortSignal): Promise<{ schema?: string; sid?: number }> {
  // A product whose NLS form is not validated must not fail the connect on it (the decoder handles defaults).
  for (const statement of profile.nlsSetup) {
    const setup = sessionStatement(conn, statement, timeoutMs, signal)
    if (profile.nlsSetupTolerant) {
      await setup.catch((error: unknown) => {
        if (signal.aborted) throw error
        // A compatibility product may lack one of the NLS syntax forms. Only a statement-level
        // refusal is tolerable. Deadlines/cancellation, dead connections, auth and permission
        // failures must abort the handshake; swallowing a raceAbort timeout would leave its execute
        // running while the next setup/probe statement starts on the same connection.
        const kind = classifyOracleError(error).kind
        if (kind === 'syntax' || kind === 'unsupported' || kind === 'data' || kind === 'not-found') return
        throw error
      })
    } else await setup
  }
  return probeCurrentSchema(conn, timeoutMs, signal)
}

function createRuntime(profile: OracleProfile, deps: OracleRuntimeDeps): ProductRuntime {
  const getConnection = deps.getConnection ?? ((options) => oracledb.getConnection(options))
  const runtime: ProductRuntime = {
    async validateConnection(input: ConnectionDraft): Promise<ConnectionIssue[]> {
      return validateOracleConnection(input)
    },
    async connect(request): Promise<DriverSession> {
      if (request.signal.aborted) throw fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.')
      if (request.namespace.length > 1) throw fault('protocol', 'DC-NAMESPACE-LEVELS', 'Oracle objects use a single schema namespace level.')
      const { config, issues } = readOracleConfig(request.options, request.secrets)
      if (config === undefined) {
        throw fault('protocol', 'DC-OPTIONS', `Invalid Oracle connection options: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`)
      }
      const timeoutMs = connectTimeoutMs(request.timeouts.connectMs)
      const conn = await openOnce(getConnection, config, 'try', timeoutMs, request.signal)
      try {
        // Bound every round trip on the connection itself before the handshake runs (the NLS
        // statements and CURRENT_SCHEMA included): a statement then ends (NJS-123, broken like a
        // cancel) even if the Host's signal arrives late. A connection without the attribute keeps the Host timer.
        let statementTimeout: 'server' | 'host' = 'host'
        const statementMs = statementTimeoutMs(request.timeouts?.statementMs)
        if (statementMs !== undefined) {
          try { conn.callTimeout = statementMs; statementTimeout = 'server' } catch { /* not supported: the Host timer remains */ }
        }
        const info = await setupConnection(conn, profile, timeoutMs, request.signal)
        if (request.signal.aborted) throw fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.')
        const requestedNamespace = request.namespace[0]?.trim()
        // The target's schema is where unqualified names of a run resolve, as the catalog and the SQL tab show it.
        let defaultSchema = requestedNamespace !== undefined && requestedNamespace !== '' ? requestedNamespace : (info.schema ?? config.user.toUpperCase())
        if (requestedNamespace !== undefined && requestedNamespace !== '') defaultSchema = await applyCurrentSchema(conn, requestedNamespace, timeoutMs, request.signal)
        return new OracleSession(conn, {
          profile, config, defaultSchema, readOnly: request.access === 'read-only',
          ...(info.sid === undefined ? {} : { selfSid: info.sid }),
          statementTimeout,
        })
      } catch (error) {
        await conn.close().catch(() => undefined)
        throw error
      }
    },
    valueCodec: oracleValueCodec,
    classifyError: classifyOracleError,
  }
  return runtime
}

export function createOracleRuntime(productId: string, deps: OracleRuntimeDeps = {}): ProductRuntime {
  if (productId !== 'oracle') throw new Error(`The native Oracle DriverPack serves only product "oracle", not "${productId}".`)
  const profile = profileOf(productId)
  if (profile === undefined) throw new Error(`The Oracle DriverPack has no product "${productId}".`)
  return createRuntime(profile, deps)
}

export { oracleManifest as manifest } from './manifest.ts'
