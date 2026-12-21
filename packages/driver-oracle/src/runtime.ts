import type { ConnectionDraft, ConnectionIssue, DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { OraConnection } from './oracledb-types.ts'
import { oracle as oracledb } from './oracledb.ts'
import { connectStringFor, readOracleConfig, tlsProtocols, validateOracleConnection, type OracleConnectionConfig } from './config.ts'
import { classifyOracleError, fault, oraNumber } from './errors.ts'
import { profileOf, type OracleProfile } from './profile.ts'
import { oracleDialect } from './dialect.ts'
import { oracleValueCodec } from './values.ts'
import { OracleSession } from './session.ts'

const NLS_ORACLE = "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'"
const NLS_SEPARATE = [
  "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'",
  "ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'",
  "ALTER SESSION SET NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'",
] as const

function connectTimeoutMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.trunc(value)) : 15_000
}

/** Resolves the physical connection, committing to close a connection that arrives after abort/timeout. */
async function openOnce(config: OracleConnectionConfig, protocol: 'tcp' | 'tcps' | 'try', timeoutMs: number, signal: AbortSignal): Promise<OraConnection> {
  const protocols: readonly ('tcp' | 'tcps')[] = protocol === 'try' ? tlsProtocols(config.tls) : [protocol]
  let lastError: unknown
  for (let index = 0; index < protocols.length; index += 1) {
    if (signal.aborted) throw fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.')
    try {
      return await connectAttempt(config, protocols[index]!, timeoutMs, signal)
    } catch (error) {
      lastError = error
      if (signal.aborted || error instanceof Error && error.name === 'OracleConnectAbort') throw error
      if (index === protocols.length - 1) break
      const num = oraNumber(error)
      // Credentials reached a live server: falling back to another transport would only mask it.
      if (num !== undefined && [1017, 28000, 28001, 28002, 28003].includes(num)) break
    }
  }
  throw lastError
}

function connectAttempt(config: OracleConnectionConfig, protocol: 'tcp' | 'tcps', timeoutMs: number, signal: AbortSignal): Promise<OraConnection> {
  return new Promise<OraConnection>((resolve, reject) => {
    let settled = false
    let abandoned = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (error: unknown, conn?: OraConnection): void => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== undefined) reject(error)
      else resolve(conn!)
    }
    const onAbort = (): void => {
      abandoned = true
      finish(fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      abandoned = true
      finish(fault('timeout', 'DC-CONNECT-TIMEOUT', `Connecting timed out after ${timeoutMs} ms.`))
    }, timeoutMs)
    timer.unref?.()
    const pending = oracledb.getConnection({
      user: config.user,
      ...(config.password === undefined ? {} : { password: config.password }),
      connectString: connectStringFor(config, protocol),
      connectTimeout: timeoutMs,
    })
    pending.then((conn) => {
      if (abandoned) void conn.close().catch(() => undefined)
      finish(undefined, conn)
    }, (error: unknown) => {
      if (abandoned) finish(new Error('abandoned'))
      else finish(error)
    })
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
  if (!profile.oceanbase) {
    await conn.execute(NLS_ORACLE, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
  } else {
    for (const statement of NLS_SEPARATE) await conn.execute(statement, [], { outFormat: oracledb.OUT_FORMAT_OBJECT }).catch(() => undefined)
  }
  return probeCurrentSchema(conn)
}

function createRuntime(profile: OracleProfile): ProductRuntime {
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
        conn = await openOnce(config, 'try', timeoutMs, request.signal)
      } catch (error) {
        if (error instanceof Error && error.name === 'OracleConnectAbort') throw fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.')
        throw error
      }
      try {
        const info = await setupConnection(conn, profile)
        if (request.signal.aborted) throw fault('cancelled', 'DC-CONNECT-CANCELLED', 'Connecting was cancelled.')
        const requestedNamespace = request.namespace[0]?.trim()
        const defaultSchema = requestedNamespace !== undefined && requestedNamespace !== '' ? requestedNamespace : (info.schema ?? config.user.toUpperCase())
        return new OracleSession(conn, {
          profile, config, defaultSchema, readOnly: request.access === 'read-only',
          ...(info.sid === undefined ? {} : { selfSid: info.sid }),
        })
      } catch (error) {
        await conn.close().catch(() => undefined)
        throw error
      }
    },
    dialect: oracleDialect,
    valueCodec: oracleValueCodec,
    classifyError: classifyOracleError,
    supportedFeatures: { 'query.cancel.protocol': true },
  }
  return runtime
}

export function createOracleRuntime(productId: string): ProductRuntime {
  const profile = profileOf(productId)
  if (profile === undefined) throw new Error(`The Oracle DriverPack has no product "${productId}".`)
  return createRuntime(profile)
}

export { oracleManifest as manifest } from './manifest.ts'
