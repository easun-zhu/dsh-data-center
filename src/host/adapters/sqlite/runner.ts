/**
 * SQLite statement runner: a child process owning one DatabaseSync connection (design §7.2, S5 finding:
 * node:sqlite steps a statement inside a C++ loop, so a worker cannot be terminated mid-statement — a
 * process can be killed at any instant, which is what cancel means).
 *
 * Built by itself as lib/sqlite-runner.js (scripts/build.mjs) and spawned by adapters/sqlite/connection.ts
 * over an IPC channel of JSON messages:
 *   → { id, kind: 'open', path, readOnly }         ← { id, ok: true, version } | { id, ok: false, … }
 *   → { id, kind: 'query', sql, params, maxRows? } ← { id, ok: true, columns, rows, truncated, affectedRows?, insertId? } | { id, ok: false, … }
 *   → { id, kind: 'transaction' }                  ← { id, ok: true, inTransaction }
 *   → { id, kind: 'close' }                        ← { id, ok: true }, then the process exits
 *   → { id, kind: 'cursorOpen', sql, params }      ← { id, ok: true, cursorId, columns } | { id, ok: false, … }
 *   → { id, kind: 'cursorFetch', cursorId, count } ← { id, ok: true, rows, hasMore } | { id, ok: false, code: 'DC_CURSOR_CLOSED' }
 *   → { id, kind: 'cursorClose', cursorId }        ← { id, ok: true }
 * A failure answers { ok: false, message, errcode, code } with SQLite's numeric result code.
 *
 * Integers are read as BigInt so values beyond 2^53 never round; the runner turns them into strings, binary
 * into a tagged `hex:` string, exactly the ResultCell contract the other adapters follow. With `maxRows` a
 * row statement is stepped lazily and stopped one row past the cap (`truncated` says so), so a million-row
 * table costs the cap, not the table; a cursor (M4 round 14, 续取) keeps the statement mid-iteration and
 * pulls later batches from the same iterator.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

interface OpenRequest { readonly id: number; readonly kind: 'open'; readonly path: string; readonly readOnly: boolean }
interface QueryRequest {
  readonly id: number
  readonly kind: 'query'
  readonly sql: string
  readonly params: readonly unknown[]
  /** The row cap the Host asked for; absent = every row (metadata reads, the Host's own small statements). */
  readonly maxRows?: number
}
interface TransactionRequest { readonly id: number; readonly kind: 'transaction' }
interface CloseRequest { readonly id: number; readonly kind: 'close' }
interface CursorOpenRequest { readonly id: number; readonly kind: 'cursorOpen'; readonly sql: string; readonly params: readonly unknown[] }
interface CursorFetchRequest { readonly id: number; readonly kind: 'cursorFetch'; readonly cursorId: number; readonly count: number }
interface CursorCloseRequest { readonly id: number; readonly kind: 'cursorClose'; readonly cursorId: number }
type Request = OpenRequest | QueryRequest | TransactionRequest | CloseRequest | CursorOpenRequest | CursorFetchRequest | CursorCloseRequest

type Reply =
  | { readonly id: number; readonly ok: true; readonly version: string }
  | { readonly id: number; readonly ok: true; readonly columns: { readonly name: string; readonly type: string }[]; readonly rows: unknown[][]; readonly truncated: boolean; readonly affectedRows?: number; readonly insertId?: string | null }
  | { readonly id: number; readonly ok: true; readonly inTransaction: boolean }
  | { readonly id: number; readonly ok: true }
  | { readonly id: number; readonly ok: true; readonly cursorId: number; readonly columns: { readonly name: string; readonly type: string }[] }
  | { readonly id: number; readonly ok: true; readonly rows: unknown[][]; readonly hasMore: boolean }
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

/** The most a capped read steps: one row past the cap, which is how "there are more" is known without counting. */
function rowCapOf(request: QueryRequest): number {
  if (!Number.isSafeInteger(request.maxRows) || (request.maxRows as number) < 1) return Number.POSITIVE_INFINITY
  return request.maxRows! + 1
}

interface OpenCursor {
  readonly columns: { readonly name: string; readonly type: string }[]
  readonly iterator: Iterator<Record<string, unknown>>
  /** The row past the count that proved "more"; the next fetch hands it out first. */
  pending: Record<string, unknown> | undefined
}

const cursors = new Map<number, OpenCursor>()
let nextCursorId = 1

const cursorClosed = (id: number): Reply => ({ id, ok: false, message: 'The cursor is closed.', code: 'DC_CURSOR_CLOSED' })

function cellsOf(cursor: OpenCursor, row: Record<string, unknown>): unknown[] {
  return cursor.columns.map((column) => toCell(row[column.name]))
}

/** Ends a cursor: returning the iterator resets the statement; a cursor already gone is fine. */
function closeCursor(cursorId: number): void {
  const cursor = cursors.get(cursorId)
  if (cursor === undefined) return
  cursors.delete(cursorId)
  try { cursor.iterator.return?.() } catch { /* the statement was already reset */ }
}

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
    for (const cursorId of [...cursors.keys()]) closeCursor(cursorId)
    const closing = db
    db = undefined
    closing.close()
    return { id: request.id, ok: true }
  }
  if (request.kind === 'transaction') return { id: request.id, ok: true, inTransaction: db.isTransaction }
  if (request.kind === 'cursorClose') {
    closeCursor(request.cursorId)
    return { id: request.id, ok: true }
  }
  if (request.kind === 'cursorFetch') {
    const cursor = cursors.get(request.cursorId)
    if (cursor === undefined) return cursorClosed(request.id)
    // Raw records until the batch is cut: the row past the count stays a record, so the next fetch maps it like any other.
    const raw: Record<string, unknown>[] = []
    let exhausted = false
    if (cursor.pending !== undefined) { raw.push(cursor.pending); cursor.pending = undefined }
    try {
      while (raw.length < request.count + 1) {
        const next = cursor.iterator.next()
        if (next.done) { exhausted = true; break }
        raw.push(next.value)
      }
    } catch (error) {
      closeCursor(request.cursorId)
      return failure(request.id, error)
    }
    const hasMore = raw.length > request.count
    if (hasMore) cursor.pending = raw[request.count]
    // The end of the source: the statement is reset at once, not when the Domain gets around to closing it.
    if (!hasMore && exhausted) closeCursor(request.cursorId)
    return { id: request.id, ok: true, rows: raw.slice(0, request.count).map((row) => cellsOf(cursor, row)), hasMore }
  }
  let statement: StatementSync
  try {
    statement = db.prepare(request.sql)
  } catch (error) {
    return failure(request.id, error)
  }
  statement.setReadBigInts(true)
  const columns = statement.columns().map((column) => ({ name: column.name, type: String(column.type ?? '').toUpperCase() }))
  if (request.kind === 'cursorOpen') {
    if (columns.length === 0) return { id: request.id, ok: false, message: 'The statement returns no result set.', code: 'DC_NO_RESULT_SET' }
    const cursorId = nextCursorId++
    cursors.set(cursorId, { columns, iterator: statement.iterate(...(request.params as never[])) as Iterator<Record<string, unknown>>, pending: undefined })
    return { id: request.id, ok: true, cursorId, columns }
  }
  try {
    if (columns.length > 0) {
      const cap = rowCapOf(request)
      const rows: unknown[][] = []
      let truncated = false
      // iterate() steps one row per pull; leaving the loop resets the statement, so a capped read never
      // materializes what it does not hand over.
      for (const row of statement.iterate(...(request.params as never[])) as IterableIterator<Record<string, unknown>>) {
        if (rows.length >= cap) { truncated = true; break }
        rows.push(columns.map((column) => toCell(row[column.name])))
      }
      return { id: request.id, ok: true, columns, rows, truncated }
    }
    const result = statement.run(...(request.params as never[]))
    return { id: request.id, ok: true, columns, rows: [], truncated: false, affectedRows: Number(result.changes), insertId: String(result.lastInsertRowid) }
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
