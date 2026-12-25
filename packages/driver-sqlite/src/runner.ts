/**
 * Child-process SQLite runner, served over the SDK sidecar protocol (JSON lines on stdin / stdout).
 *
 * Node's node:sqlite steps inside a C++ loop and cannot be interrupted, so a true cancel is the host
 * killing this process. One process owns one DatabaseSync, every cursor (a paused StatementSync
 * iterator) and the transaction state. Only JSON crosses the wire: bound bytes arrive as base64,
 * cells leave as JSON-safe RawCell values (int64 as decimal text, bytes as base64, text as itself).
 *
 * node:sqlite executes only the first statement of a prepared text and exposes no prepare tail
 * (`remainingSql` is absent on Node 24), so the SDK splitter — the one boundary authority of the
 * workbench — decides here too: a text holding more than one statement is refused instead of
 * half-run, and a text the splitter cannot read goes to SQLite untouched so the server reports the
 * syntax error itself.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { base64ToBytes, bytesToBase64, utf8Bytes } from '@dsh-data-center/driver-sdk/cells'
import { leadingKeyword, serveSidecar, skipLeadingTrivia } from '@dsh-data-center/driver-sdk/runtime'
import { SqlBoundaryError, splitSqlBoundaries } from '@dsh-data-center/driver-sdk/sql'
import type { JsonObject } from '@dsh-data-center/driver-sdk/wire'
import { authoring } from './manifest.ts'
import {
  DEFAULT_BUSY_TIMEOUT_MS, batchCount, busyTimeoutOf, positiveLimit,
  type EncodedParam, type RawCell, type RunnerColumn, type RunnerMessage, type RunnerOkReply,
} from './protocol.ts'

interface Cursor {
  id: number
  readonly iterator: IterableIterator<RawCell[]>
  pending: RawCell[] | undefined
  exhausted: boolean
}

let db: DatabaseSync | undefined
let nextCursorId = 1
const cursors = new Map<number, Cursor>()

/* -------------------------------------------------------------------------- */
/* Encoding                                                                    */
/* -------------------------------------------------------------------------- */

type BindValue = null | number | bigint | string | Uint8Array

/** A JSON parameter as node:sqlite binds it (booleans are refused there, so they become 1 / 0). */
function encodeParam(param: EncodedParam): BindValue {
  if (param === null || typeof param === 'number' || typeof param === 'string') return param
  if (typeof param === 'boolean') return param ? 1 : 0
  if ('$int64' in param) {
    if (!/^-?\d+$/.test(param.$int64)) throw Object.assign(new Error(`Invalid int64 parameter "${param.$int64}".`), { code: 'DC_BAD_PARAM' })
    const value = BigInt(param.$int64)
    // SQLite INTEGER is a signed 64-bit value; a wider one is a data error, never a silent wrap.
    if (value > 9223372036854775807n || value < -9223372036854775808n) {
      throw Object.assign(new Error(`int64 parameter ${param.$int64} is out of the SQLite INTEGER range.`), { code: 'DC_INT64_RANGE' })
    }
    return value
  }
  if ('$bytes' in param) return base64ToBytes(param.$bytes)
  throw Object.assign(new Error('Invalid SQLite runner parameter.'), { code: 'DC_BAD_PARAM' })
}

interface CellBudget { readonly maxCellBytes: number }

/** A UTF-8 text prefix of at most `maxBytes` bytes that does not split a code point. */
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  // Back up over continuation bytes so the cut never lands inside a multi-byte sequence.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

function encodeCell(raw: unknown, budget: CellBudget): RawCell {
  if (raw === null || raw === undefined) return null
  switch (typeof raw) {
    case 'number': return Number.isFinite(raw) ? raw : { $float: Number.isNaN(raw) ? 'NaN' : raw > 0 ? 'Infinity' : '-Infinity' }
    case 'bigint': return { $int64: raw.toString() }
    case 'boolean': return raw
    case 'string': {
      if (!Number.isFinite(budget.maxCellBytes) || utf8Bytes(raw) <= budget.maxCellBytes) return raw
      return { $text: truncateUtf8(raw, budget.maxCellBytes), truncated: true }
    }
    case 'object': {
      if (raw instanceof Uint8Array) {
        if (!Number.isFinite(budget.maxCellBytes) || raw.byteLength <= budget.maxCellBytes) return { $bytes: bytesToBase64(raw) }
        return { $bytes: bytesToBase64(raw.subarray(0, budget.maxCellBytes)), truncated: true }
      }
      return { $opaque: String(raw) }
    }
    default: return { $opaque: String(raw) }
  }
}

/** The `maxBytes` budget counts a row as its JSON wire form, UTF-8 encoded. */
function rowBytes(row: readonly RawCell[]): number {
  return Buffer.byteLength(JSON.stringify(row), 'utf8')
}

/* -------------------------------------------------------------------------- */
/* Statement helpers                                                           */
/* -------------------------------------------------------------------------- */

function sqliteFailure(message: string, errcode: number): Error {
  return Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode })
}

function columnsOf(statement: StatementSync): RunnerColumn[] {
  return statement.columns().map((column) => {
    const mapped: { name: string; nativeType: string; table?: string; column?: string; database?: string } = {
      name: typeof column.name === 'string' ? column.name : '',
      nativeType: column.type == null ? '' : String(column.type),
    }
    if (typeof column.table === 'string' && column.table.length > 0) mapped.table = column.table
    if (typeof column.column === 'string' && column.column.length > 0) mapped.column = column.column
    if (typeof column.database === 'string' && column.database.length > 0) mapped.database = column.database
    return mapped
  })
}

function configureStatement(statement: StatementSync): boolean {
  statement.setReadBigInts(true)
  const candidate = statement as StatementSync & { setReturnArrays?: (enabled: boolean) => void }
  if (typeof candidate.setReturnArrays === 'function') {
    candidate.setReturnArrays(true)
    return true
  }
  return false
}

/** Wraps the raw iterator so every row is a JSON-safe `RawCell[]` under the cell budget. */
function wrapIterator(raw: IterableIterator<unknown>, columns: readonly RunnerColumn[], arrays: boolean, budget: CellBudget): IterableIterator<RawCell[]> {
  const mapRow = (value: unknown): RawCell[] => {
    if (arrays && Array.isArray(value)) return value.map((cell) => encodeCell(cell, budget))
    const record = (value ?? {}) as Record<string, unknown>
    return columns.map((column) => encodeCell(record[column.name], budget))
  }
  const mapped: IterableIterator<RawCell[]> = {
    next(): IteratorResult<RawCell[]> {
      const next = raw.next()
      if (next.done === true) return { done: true, value: undefined }
      return { done: false, value: mapRow(next.value) }
    },
    return(): IteratorResult<RawCell[]> {
      try { raw.return?.() } catch { /* already reset */ }
      return { done: true, value: undefined }
    },
    [Symbol.iterator]() { return mapped },
  }
  return mapped
}

function closeIterator(cursor: Cursor): void {
  if (cursor.exhausted) return
  try { cursor.iterator.return?.() } catch { /* statement was already reset */ }
  cursor.exhausted = true
}

function closeAllCursors(): void {
  for (const cursor of cursors.values()) closeIterator(cursor)
  cursors.clear()
}

/**
 * The one statement SQLite will run. node:sqlite silently drops everything after the first `;`
 * (and exposes no tail), so the text is checked here: more than one statement is `unsupported`
 * (`DC_MULTI_STATEMENT`), none at all is a data error (`DC_EMPTY_STATEMENT`), and a text the
 * splitter cannot read (an unterminated literal or comment) goes to SQLite as it is — the server
 * reports the syntax error itself and the splitter never guesses a boundary.
 */
function singleStatement(sql: string): string {
  let ranges
  try {
    ranges = splitSqlBoundaries(sql, authoring)
  } catch (error) {
    if (error instanceof SqlBoundaryError) return sql
    throw error
  }
  if (ranges.length === 0) throw Object.assign(new Error('The SQLite statement is empty (whitespace or comments only).'), { code: 'DC_EMPTY_STATEMENT' })
  if (ranges.length > 1) {
    throw Object.assign(new Error(`SQLite runs one statement per execute; ${ranges.length} statements were sent.`), { code: 'DC_MULTI_STATEMENT' })
  }
  const first = ranges[0]!
  const text = sql.slice(first.start, first.end)
  // A segment holding only comments (`SELECT 1; /* ; */ ; SELECT 2`) is no statement either.
  if (skipLeadingTrivia(text, authoring) >= text.length) {
    throw Object.assign(new Error('The SQLite statement is empty (whitespace or comments only).'), { code: 'DC_EMPTY_STATEMENT' })
  }
  return text
}

/** `total_changes` is never reset by DDL and counts every row a statement (and its triggers) changed. */
function totalChanges(): number {
  if (db === undefined) return 0
  const row = db.prepare('SELECT total_changes() AS n').get() as { n?: unknown } | undefined
  return Number(row?.n ?? 0)
}

/** The status of a statement without result columns: this statement's own row count, plus the insert id of an INSERT / REPLACE. */
function statusOf(sql: string, changes: number): { affectedRows: number; insertId?: string } {
  if (db === undefined) return { affectedRows: changes }
  const keyword = leadingKeyword(sql, authoring)
  if (keyword !== 'INSERT' && keyword !== 'REPLACE') return { affectedRows: changes }
  try {
    const row = db.prepare('SELECT last_insert_rowid() AS insert_id').get() as { insert_id?: unknown } | undefined
    return { affectedRows: changes, insertId: String(row?.insert_id ?? '0') }
  } catch {
    return { affectedRows: changes }
  }
}

/** Pull at most `count` rows and peek one more so `hasMore` is exact even on a full batch. */
function pullRows(cursor: Cursor, count: number, maxBytes: number): { rows: RawCell[][]; hasMore: boolean } {
  const rows: RawCell[][] = []
  let bytes = 0
  try {
    while (rows.length < count) {
      if (cursor.pending !== undefined) {
        const pendingBytes = rowBytes(cursor.pending)
        // The row-byte budget stops at the current row; the row that would cross it stays pending.
        if (rows.length > 0 && bytes + pendingBytes > maxBytes) return { rows, hasMore: true }
        rows.push(cursor.pending)
        bytes += pendingBytes
        cursor.pending = undefined
        continue
      }
      if (cursor.exhausted) break
      const next = cursor.iterator.next()
      if (next.done === true) {
        cursor.exhausted = true
        break
      }
      const nextBytes = rowBytes(next.value)
      if (rows.length > 0 && bytes + nextBytes > maxBytes) {
        cursor.pending = next.value
        return { rows, hasMore: true }
      }
      rows.push(next.value)
      bytes += nextBytes
    }
    if (cursor.pending === undefined && !cursor.exhausted) {
      const next = cursor.iterator.next()
      if (next.done === true) cursor.exhausted = true
      else cursor.pending = next.value
    }
    return { rows, hasMore: cursor.pending !== undefined }
  } catch (error) {
    closeIterator(cursor)
    throw error
  }
}

/* -------------------------------------------------------------------------- */
/* Request handling                                                            */
/* -------------------------------------------------------------------------- */

function openDatabase(message: Extract<RunnerMessage, { kind: 'open' }>): RunnerOkReply {
  if (db !== undefined) throw new Error('The SQLite database is already open.')
  const path = message.path
  // node:sqlite honours `file:` URIs natively (`file:x.db?mode=ro` opens read-only), so a URI names its
  // own file and is never checked for existence here; a plain path must exist because nothing is created implicitly.
  const isUri = /^file:/i.test(path)
  if (!isUri && path !== ':memory:' && !existsSync(path)) {
    throw sqliteFailure(`SQLite database file does not exist: ${path}`, 14)
  }
  const busy = busyTimeoutOf(message.busyTimeoutMs) ?? DEFAULT_BUSY_TIMEOUT_MS
  try {
    // `timeout` is PRAGMA busy_timeout: 0 makes a locked database fail at once with SQLITE_BUSY.
    db = new DatabaseSync(path, { readOnly: message.readOnly, timeout: busy, open: true })
    db.exec('PRAGMA foreign_keys = ON')
    const row = db.prepare('SELECT sqlite_version() AS version').get() as { version?: unknown } | undefined
    return { kind: 'open', version: String(row?.version ?? ''), inTransaction: db.isTransaction }
  } catch (error) {
    try { db?.close() } catch { /* open failed */ }
    db = undefined
    throw error
  }
}

function handle(message: RunnerMessage): RunnerOkReply {
  switch (message.kind) {
    case 'open': return openDatabase(message)
    default: break
  }

  if (db === undefined) throw new Error('The SQLite database is not open.')
  switch (message.kind) {
    case 'close': {
      closeAllCursors()
      const closing = db
      db = undefined
      closing.close()
      return { kind: 'close' }
    }
    case 'inTransaction':
      return { kind: 'inTransaction', inTransaction: db.isTransaction }
    case 'transaction': {
      closeAllCursors()
      // `BEGIN IMMEDIATE` takes the write lock at once (the plain `BEGIN` defers it to the first write).
      const sql = message.action === 'begin' ? (message.immediate === true ? 'BEGIN IMMEDIATE' : 'BEGIN')
        : message.action === 'commit' ? 'COMMIT' : 'ROLLBACK'
      db.exec(sql)
      return { kind: 'transaction', inTransaction: db.isTransaction }
    }
    case 'cursorClose': {
      const cursor = cursors.get(message.cursorId)
      if (cursor !== undefined) {
        cursors.delete(message.cursorId)
        closeIterator(cursor)
      }
      return { kind: 'cursorClose' }
    }
    case 'fetch': {
      const cursor = cursors.get(message.cursorId)
      if (cursor === undefined) throw Object.assign(new Error('No active continuation cursor.'), { code: 'DC_NO_ACTIVE_CURSOR' })
      const count = batchCount(message.maxRows, message.fetchSize)
      const batch = pullRows(cursor, count, positiveLimit(message.maxBytes) ?? Number.POSITIVE_INFINITY)
      if (!batch.hasMore) {
        cursors.delete(message.cursorId)
        closeIterator(cursor)
      }
      return { kind: 'fetch', rows: batch.rows, hasMore: batch.hasMore }
    }
    case 'query': {
      const statement = db.prepare(singleStatement(message.sql))
      const arrays = configureStatement(statement)
      const columns = columnsOf(statement)
      if (columns.length === 0) return { kind: 'query', columns, rows: [] }
      const budget: CellBudget = { maxCellBytes: positiveLimit(message.maxCellBytes) ?? Number.POSITIVE_INFINITY }
      const cap = positiveLimit(message.maxRows) ?? Number.MAX_SAFE_INTEGER
      const rows: RawCell[][] = []
      const iterator = wrapIterator(statement.iterate(...(message.params.map(encodeParam) as never[])) as IterableIterator<unknown>, columns, arrays, budget)
      for (const row of iterator) {
        if (rows.length >= cap) break
        rows.push(row)
      }
      try { iterator.return?.() } catch { /* done */ }
      return { kind: 'query', columns, rows }
    }
    case 'execute': {
      closeAllCursors()
      const sql = singleStatement(message.sql)
      const statement = db.prepare(sql)
      const arrays = configureStatement(statement)
      const columns = columnsOf(statement)
      const budget: CellBudget = { maxCellBytes: positiveLimit(message.maxCellBytes) ?? Number.POSITIVE_INFINITY }
      const params = message.params.map(encodeParam) as never[]
      const before = totalChanges()
      if (columns.length === 0) {
        // No result columns: the statement produces a status. `changes()` would echo the previous
        // DML after a DDL statement; the `total_changes` delta is this statement's own count.
        statement.run(...params)
        return { kind: 'execute', columns: [], rows: [], hasMore: false, continuation: false, ...statusOf(sql, totalChanges() - before) }
      }
      // Result columns (a read, `PRAGMA`, `EXPLAIN`, or DML with `RETURNING`) stream as rows; the
      // session reports them as a rows result and no affected-row count.
      const iterator = wrapIterator(statement.iterate(...params) as IterableIterator<unknown>, columns, arrays, budget)
      const cursor: Cursor = { id: 0, iterator, pending: undefined, exhausted: false }
      const offset = Number.isFinite(message.offset) && message.offset > 0 ? Math.floor(message.offset) : 0
      let skipped = 0
      while (skipped < offset) {
        const next = cursor.iterator.next()
        if (next.done === true) { cursor.exhausted = true; break }
        skipped += 1
      }
      const count = batchCount(message.maxRows, message.fetchSize)
      const batch = pullRows(cursor, count, positiveLimit(message.maxBytes) ?? Number.POSITIVE_INFINITY)
      if (batch.hasMore && message.continuable) {
        const cursorId = nextCursorId++
        cursor.id = cursorId
        cursors.set(cursorId, cursor)
        return { kind: 'execute', columns, rows: batch.rows, hasMore: true, continuation: true, cursorId }
      }
      closeIterator(cursor)
      return { kind: 'execute', columns, rows: batch.rows, hasMore: batch.hasMore, continuation: false }
    }
    default:
      throw new Error('Unknown SQLite runner request.')
  }
}

/* -------------------------------------------------------------------------- */
/* Serving                                                                     */
/* -------------------------------------------------------------------------- */

function shutdownDatabase(): void {
  try { closeAllCursors() } catch { /* best effort */ }
  try { db?.close() } catch { /* best effort */ }
  db = undefined
}

/** One request → one reply body; errors carry their codes so the host classifies them exactly. */
export async function handleRequest(payload: JsonObject): Promise<JsonObject | void> {
  const { id: _id, ...request } = payload
  return handle(request as unknown as RunnerMessage) as unknown as JsonObject
}

/**
 * Serve until stdin ends or a `shutdown` frame arrives (the SDK's own graceful-close frame, which
 * the host sends before it would otherwise kill us); either way the database is closed first.
 */
await serveSidecar(process.stdin, process.stdout, handleRequest, {
  onShutdown: () => { shutdownDatabase() },
})
shutdownDatabase()
process.exit(0)
