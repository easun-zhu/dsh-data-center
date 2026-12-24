import type { ConnectionDraft, ConnectionIssue, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { raceAbort } from '@dsh-data-center/driver-sdk/runtime'
import type { OraConnection, OracleModule } from './oracledb-types.ts'
import { oracle as oracledb } from './oracledb.ts'
import { connectStringFor, readOracleConfig, tlsProtocols, validateOracleConnection, type OracleConnectionConfig } from './config.ts'
import { classifyOracleError, fault, oraNumber } from './errors.ts'
import { profileOf, type OracleProfile } from './profile.ts'
import { oracleDialect } from './dialect.ts'
import { oracleValueCodec } from './values.ts'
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

async function probeCurrentSchema(conn: OraConnection): Promise<{ schema?: string; sid?: number }> {
  try {
    const result = await conn.execute(
      "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS schema_name, SYS_CONTEXT('USERENV', 'SID') AS sid FROM dual",
      [], { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 1 },
    )
    const row = (result.rows?.[0] ?? {}) as Record<string, unknown>
    const schema = row.schema_name ?? row.SCHEMA_NAME
    const sid = row.sid ?? row.SID
    return {
      ...(typeof schema === 'string' && schema !== '' ? { schema } : {}),
      ...(sid !== undefined && sid !== null && Number.isFinite(Number(sid)) ? { sid: Number(sid) } : {}),
    }
  } catch {
    return {}
  }
}

async function setupConnection(conn: OraConnection, profile: OracleProfile): Promise<{ schema?: string; sid?: number }> {
  // A product whose NLS form is not validated must not fail the connect on it (the decoder handles defaults).
  for (const statement of profile.nlsSetup) {
    const setup = conn.execute(statement, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
    if (profile.nlsSetupTolerant) await setup.catch(() => undefined)
    else await setup
  }
  return probeCurrentSchema(conn)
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
      let conn: OraConnection
      try {
        conn = await openOnce(getConnection, config, 'try', timeoutMs, request.signal)
      } catch (error) {
        throw error
      }
      try {
        // Bound every round trip on the connection itself: a statement then ends (NJS-123, broken like a
        // cancel) even if the Host's signal arrives late. A connection without the attribute keeps the Host timer.
        let statementTimeout: 'server' | 'host' = 'host'
        const statementMs = statementTimeoutMs(request.timeouts?.statementMs)
        if (statementMs !== undefined) {
          try { conn.callTimeout = statementMs; statementTimeout = 'server' } catch { /* not supported: the Host timer remains */ }
        }
        const info = await setupConnection(conn, profile)
        if (request.signal.aborted) throw fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.')
        const requestedNamespace = request.namespace[0]?.trim()
        // The target's schema is where unqualified names of a run resolve, as the catalog and the SQL tab show it.
        if (requestedNamespace !== undefined && requestedNamespace !== '') {
          await conn.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${oracleDialect.quoteIdentifier(requestedNamespace)}`, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
        }
        const defaultSchema = requestedNamespace !== undefined && requestedNamespace !== '' ? requestedNamespace : (info.schema ?? config.user.toUpperCase())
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
    dialect: oracleDialect,
    valueCodec: oracleValueCodec,
    classifyError: classifyOracleError,
  }
  return runtime
}

export function createOracleRuntime(productId: string, deps: OracleRuntimeDeps = {}): ProductRuntime {
  const profile = profileOf(productId)
  if (profile === undefined) throw new Error(`The Oracle DriverPack has no product "${productId}".`)
  return createRuntime(profile, deps)
}

export { oracleManifest as manifest } from './manifest.ts'
