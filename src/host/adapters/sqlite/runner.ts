/**
 * SQLite statement runner: a child process owning one DatabaseSync connection (design §7.2, S5 finding:
 * node:sqlite steps a statement inside a C++ loop, so a worker cannot be terminated mid-statement — a
 * process can be killed at any instant, which is what cancel means).
 *
 * Built by itself as lib/sqlite-runner.js (scripts/build.mjs) and spawned by adapters/sqlite/connection.ts
 * over an IPC channel of JSON messages:
 *   → { id, kind: 'open', path, readOnly }         ← { id, ok: true, version } | { id, ok: false, … }
 *   → { id, kind: 'query', sql, params }           ← { id, ok: true, columns, rows, affectedRows?, insertId? } | { id, ok: false, … }
 *   → { id, kind: 'transaction' }                  ← { id, ok: true, inTransaction }
 *   → { id, kind: 'close' }                        ← { id, ok: true }, then the process exits
 * A failure answers { ok: false, message, errcode, code } with SQLite's numeric result code.
 *
 * Integers are read as BigInt so values beyond 2^53 never round; the runner turns them into strings, binary
 * into a tagged `hex:` string, exactly the ResultCell contract the other adapters follow.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

interface OpenRequest { readonly id: number; readonly kind: 'open'; readonly path: string; readonly readOnly: boolean }
interface QueryRequest { readonly id: number; readonly kind: 'query'; readonly sql: string; readonly params: readonly unknown[] }
interface TransactionRequest { readonly id: number; readonly kind: 'transaction' }
interface CloseRequest { readonly id: number; readonly kind: 'close' }
type Request = OpenRequest | QueryRequest | TransactionRequest | CloseRequest

type Reply =
  | { readonly id: number; readonly ok: true; readonly version: string }
  | { readonly id: number; readonly ok: true; readonly columns: { readonly name: string; readonly type: string }[]; readonly rows: unknown[][]; readonly affectedRows?: number; readonly insertId?: string | null }
  | { readonly id: number; readonly ok: true; readonly inTransaction: boolean }
  | { readonly id: number; readonly ok: true }
  | { readonly id: number; readonly ok: false; readonly message: string; readonly errcode?: number; readonly code?: string }

const send = (reply: Reply): void => { process.send?.(reply) }

const failure = (id: number, error: unknown): Reply => {
  const shape = (error ?? {}) as { message?: string; errcode?: number; code?: string }
  return { id, ok: false, message: shape.message ?? String(error), errcode: shape.errcode, code: shape.code }
}

/** Driver value → ResultCell: BigInt as text, binary as tagged hex, everything scalar as it is. */
export function toCell(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (value instanceof Uint8Array) return `hex:${Buffer.from(value).toString('hex')}`
  return String(value)
}

/** SQLite's own numeric result codes the adapter maps (sqlite3.h: 1 ERROR, 5 BUSY, 8 READONLY, 11 CORRUPT, 14 CANTOPEN). */
export const SQLITE_CANTOPEN = 14

let db: DatabaseSync | undefined

function handle(request: Request): Reply {
  if (request.kind === 'open') {
    // Opening a path that does not exist would silently create an empty database: a typo in the form must
    // not become a new file. `:memory:` is the one path that is meant to start empty.
    if (request.path !== ':memory:' && !existsSync(request.path)) {
      return { id: request.id, ok: false, message: `SQLite database file does not exist: ${request.path}`, errcode: SQLITE_CANTOPEN, code: 'ERR_SQLITE_ERROR' }
    }
    db = new DatabaseSync(request.path, { readOnly: request.readOnly, timeout: 5000 })
    db.exec('PRAGMA foreign_keys = ON')
    const version = String(db.prepare('SELECT sqlite_version() AS v').get()?.v ?? '')
    return { id: request.id, ok: true, version }
  }
  if (db === undefined) return { id: request.id, ok: false, message: 'The database is not open.', errcode: 1 }
  if (request.kind === 'close') {
    const closing = db
    db = undefined
    closing.close()
    return { id: request.id, ok: true }
  }
  if (request.kind === 'transaction') return { id: request.id, ok: true, inTransaction: db.isTransaction }
  let statement: StatementSync
  try {
    statement = db.prepare(request.sql)
  } catch (error) {
    return failure(request.id, error)
  }
  statement.setReadBigInts(true)
  const columns = statement.columns().map((column) => ({ name: column.name, type: String(column.type ?? '').toUpperCase() }))
  try {
    if (columns.length > 0) {
      const rows = statement.all(...(request.params as never[])) as Record<string, unknown>[]
      return { id: request.id, ok: true, columns, rows: rows.map((row) => columns.map((column) => toCell(row[column.name]))) }
    }
    const result = statement.run(...(request.params as never[]))
    return { id: request.id, ok: true, columns, rows: [], affectedRows: Number(result.changes), insertId: String(result.lastInsertRowid) }
  } catch (error) {
    return failure(request.id, error)
  }
}

process.on('message', (request: Request) => {
  let reply: Reply
  try {
    reply = handle(request)
  } catch (error) {
    reply = failure(request.id, error)
  }
  send(reply)
  if (request.kind === 'close' && reply.ok) {
    // Let the reply flush before exiting.
    setImmediate(() => process.exit(0))
  }
})
