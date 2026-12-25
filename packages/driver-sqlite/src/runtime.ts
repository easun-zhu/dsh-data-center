/** Stateless SQLite ProductRuntime: validation, dialect, value codec, error classifier, connect. */
import { existsSync, statSync } from 'node:fs'
import type {
  ConnectRequest, ConnectionDraft, ConnectionIssue, DriverSession, JsonObject, ProductRuntime,
} from '@dsh-data-center/driver-sdk/runtime'
import { sqliteDialect } from './dialect.ts'
import { sqliteValueCodec } from './values.ts'
import { classifyError, missingDatabaseError, protocolError, DriverFault } from './errors.ts'
import { openRunnerClient } from './runner-client.ts'
import { DEFAULT_BUSY_TIMEOUT_MS, busyTimeoutOf } from './protocol.ts'
import { SqliteSession } from './session.ts'

/** `busyTimeoutMs` field bounds (the manifest field's min / max); larger values are clamped. */
export const BUSY_TIMEOUT_MIN_MS = 0
export const BUSY_TIMEOUT_MAX_MS = 600000

export function pathFromOptions(options: JsonObject | undefined): string {
  const raw = options?.['path']
  return typeof raw === 'string' ? raw.trim() : ''
}

/** A `file:` name is a SQLite URI filename (`file:x.db?mode=ro`), opened by SQLite itself. */
export function isUriFilename(path: string): boolean {
  return /^file:/i.test(path)
}

/** `PRAGMA busy_timeout` for the connection: the field's value (0 is honoured), else the 5000 ms default. */
export function busyTimeoutFromOptions(options: JsonObject | undefined): number {
  const value = busyTimeoutOf(options?.['busyTimeoutMs'])
  return value === undefined ? DEFAULT_BUSY_TIMEOUT_MS : Math.min(Math.max(value, BUSY_TIMEOUT_MIN_MS), BUSY_TIMEOUT_MAX_MS)
}

export function normalizeDefaultNamespace(namespace: readonly string[] | undefined): string {
  return namespace?.find((part) => typeof part === 'string' && part.length > 0) ?? 'main'
}

export function createSqliteRuntime(): ProductRuntime {
  const runtime: ProductRuntime = {
    async validateConnection(input: ConnectionDraft): Promise<ConnectionIssue[]> {
      const path = pathFromOptions(input.options)
      if (path === '') return [{ path: 'path', message: 'SQLite 数据库文件路径不能为空。', code: 'required' }]
      if (path === ':memory:' || isUriFilename(path)) return []
      if (!existsSync(path)) return [{ path: 'path', message: `SQLite 数据库文件不存在：${path}`, code: 'not-found' }]
      try {
        if (!statSync(path).isFile()) return [{ path: 'path', message: `路径不是 SQLite 数据库文件：${path}`, code: 'not-a-file' }]
      } catch {
        return [{ path: 'path', message: `无法访问 SQLite 数据库文件：${path}`, code: 'not-accessible' }]
      }
      return []
    },

    async connect(request: ConnectRequest): Promise<DriverSession> {
      if (request.signal?.aborted) {
        throw new DriverFault('cancelled', 'The SQLite connection was cancelled before it started.', { driverCode: 'SQLITE_INTERRUPT' })
      }
      const path = pathFromOptions(request.options)
      if (path === '') throw protocolError('SQLite 数据库文件路径不能为空。')
      if (path !== ':memory:' && !isUriFilename(path) && !existsSync(path)) throw missingDatabaseError(path)
      const readOnly = request.access === 'read-only'
      const busyTimeoutMs = busyTimeoutFromOptions(request.options)
      const { client, version } = await openRunnerClient({
        path, readOnly, busyTimeoutMs, signal: request.signal, connectMs: request.timeouts?.connectMs,
      })
      try {
        return new SqliteSession({
          client, path, access: request.access, version,
          statementTimeoutMs: request.timeouts?.statementMs ?? 0,
          defaultSchema: normalizeDefaultNamespace(request.namespace),
          dialect: sqliteDialect, codec: sqliteValueCodec,
        })
      } catch (error) {
        await client.kill(new DriverFault('disconnect', 'The SQLite connection could not be created.', { driverCode: 'DC_CONNECT_FAILED' })).catch(() => undefined)
        throw error
      }
    },

    valueCodec: sqliteValueCodec,
    classifyError,
  }
  return runtime
}

/** One stateless shared runtime value; connect still creates an independent child per session. */
export const sqliteRuntime: ProductRuntime = createSqliteRuntime()
