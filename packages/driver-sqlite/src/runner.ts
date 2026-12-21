/**
 * Child-process SQLite runner. Node's node:sqlite steps inside a C++ loop and cannot be
 * interrupted, so a true cancel is the host killing this process. One process owns one
 * DatabaseSync, every cursor (a paused StatementSync iterator) and the transaction state.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { batchCount, type RunnerColumn, type RunnerErrorPayload, type RunnerMessage, type RunnerReply } from './protocol.ts'

interface Cursor {
  id: number
  readonly columns: readonly RunnerColumn[]
  readonly iterator: IterableIterator<unknown[]>
  pending: unknown[] | undefined
  exhausted: boolean
  readonly returningDml: boolean
}

let db: DatabaseSync | undefined
let nextCursorId = 1
const cursors = new Map<number, Cursor>()

function failurePayload(error: unknown): RunnerErrorPayload {
  const shape = (typeof error === 'object' && error !== null ? error : {}) as { message?: unknown; code?: unknown; errcode?: unknown; errstr?: unknown }
  const payload: { message: string; code?: string; errcode?: number; errstr?: string } = {
    message: typeof shape.message === 'string' ? shape.message : String(error),
  }
  if (typeof shape.code === 'string') payload.code = shape.code
  if (typeof shape.errcode === 'number') payload.errcode = shape.errcode
  if (typeof shape.errstr === 'string') payload.errstr = shape.errstr
  return payload
}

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

function wrapIterator(raw: IterableIterator<unknown>, columns: readonly RunnerColumn[], arrays: boolean): IterableIterator<unknown[]> {
  if (arrays) return raw as IterableIterator<unknown[]>
  const mapped: IterableIterator<unknown[]> = {
    next(): IteratorResult<unknown[]> {
      const next = raw.next()
      if (next.done === true) return { done: true, value: undefined }
      const record = (next.value ?? {}) as Record<string, unknown>
      return { done: false, value: columns.map((column) => record[column.name]) }
    },
    return(): IteratorResult<unknown[]> {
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

function isReturningDml(sql: string): boolean {
  return /^\s*(?:(?:--[^\n]*(?:\n|$))|\/\*[\s\S]*?\*\/|\s)*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)
}

function returningStats(): { affectedRows?: number; insertId?: string } {
  if (db === undefined) return {}
  try {
    const statement = db.prepare('SELECT changes() AS changes, last_insert_rowid() AS insert_id')
    const arrays = configureStatement(statement)
    const row = statement.get() as unknown
    if (arrays && Array.isArray(row)) {
      return { affectedRows: Number(row[0]), insertId: String(row[1]) }
    }
    const record = row as { changes?: unknown; insert_id?: unknown }
    return { affectedRows: Number(record.changes), insertId: String(record.insert_id) }
  } catch {
    return {}
  }
}

/** Pull at most `count` rows and peek one more so `hasMore` is exact even on a full batch. */
function pullRows(cursor: Cursor, count: number): { rows: unknown[][]; hasMore: boolean } {
  const rows: unknown[][] = []
  try {
    while (rows.length < count) {
      if (cursor.pending !== undefined) {
        rows.push(cursor.pending)
        cursor.pending = undefined
        continue
      }
      if (cursor.exhausted) break
      const next = cursor.iterator.next()
      if (next.done === true) {
        cursor.exhausted = true
        break
      }
      rows.push(next.value)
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

function handle(message: RunnerMessage): RunnerReply {
  const { id } = message
  const fail = (error: unknown): RunnerReply => ({ id, ok: false, error: failurePayload(error) })

  if (message.kind === 'open') {
    if (db !== undefined) return fail(new Error('The SQLite database is already open.'))
    if (message.path !== ':memory:' && !existsSync(message.path)) {
      return fail(sqliteFailure(`SQLite database file does not exist: ${message.path}`, 14))
    }
    try {
      db = new DatabaseSync(message.path, { readOnly: message.readOnly, timeout: 5000 })
      db.exec('PRAGMA foreign_keys = ON')
      const row = db.prepare('SELECT sqlite_version() AS version').get() as { version?: unknown } | undefined
      return { id, ok: true, kind: 'open', version: String(row?.version ?? ''), inTransaction: db.isTransaction }
    } catch (error) {
      try { db?.close() } catch { /* open failed */ }
      db = undefined
      return fail(error)
    }
  }

  if (db === undefined) return fail(new Error('The SQLite database is not open.'))

  try {
    switch (message.kind) {
      case 'close': {
        closeAllCursors()
        const closing = db
        db = undefined
        closing.close()
        return { id, ok: true, kind: 'close' }
      }
      case 'inTransaction':
        return { id, ok: true, kind: 'inTransaction', inTransaction: db.isTransaction }
      case 'transaction': {
        closeAllCursors()
        const sql = message.action === 'begin' ? 'BEGIN' : message.action === 'commit' ? 'COMMIT' : 'ROLLBACK'
        db.exec(sql)
        return { id, ok: true, kind: 'transaction', inTransaction: db.isTransaction }
      }
      case 'cursorClose': {
        const cursor = cursors.get(message.cursorId)
        if (cursor !== undefined) {
          cursors.delete(message.cursorId)
          closeIterator(cursor)
        }
        return { id, ok: true, kind: 'cursorClose' }
      }
      case 'fetch': {
        const cursor = cursors.get(message.cursorId)
        if (cursor === undefined) {
          return fail(Object.assign(new Error('No active continuation cursor.'), { code: 'DC_NO_ACTIVE_CURSOR' }))
        }
        const count = batchCount(message.maxRows, message.fetchSize)
        const batch = pullRows(cursor, count)
        if (!batch.hasMore) {
          cursors.delete(message.cursorId)
          closeIterator(cursor)
        }
        const stats = cursor.exhausted && cursor.returningDml ? returningStats() : {}
        return { id, ok: true, kind: 'fetch', rows: batch.rows, hasMore: batch.hasMore, ...stats }
      }
      case 'query': {
        const statement = db.prepare(message.sql)
        const arrays = configureStatement(statement)
        const columns = columnsOf(statement)
        if (columns.length === 0) return { id, ok: true, kind: 'query', columns, rows: [] }
        const cap = typeof message.maxRows === 'number' && Number.isFinite(message.maxRows) && message.maxRows >= 0
          ? Math.floor(message.maxRows) : Number.MAX_SAFE_INTEGER
        const rows: unknown[][] = []
        const iterator = wrapIterator(statement.iterate(...(message.params as never[])) as IterableIterator<unknown>, columns, arrays)
        for (const row of iterator) {
          if (rows.length >= cap) break
          rows.push(row)
        }
        try { iterator.return?.() } catch { /* done */ }
        return { id, ok: true, kind: 'query', columns, rows }
      }
      case 'execute': {
        closeAllCursors()
        const statement = db.prepare(message.sql)
        const arrays = configureStatement(statement)
        const columns = columnsOf(statement)
        if (columns.length === 0) {
          const result = statement.run(...(message.params as never[])) as { changes: number | bigint; lastInsertRowid: number | bigint }
          return {
            id, ok: true, kind: 'execute', columns: [], rows: [], hasMore: false, continuation: false,
            affectedRows: Number(result.changes), insertId: String(result.lastInsertRowid),
          }
        }
        const returningDml = isReturningDml(message.sql)
        const iterator = wrapIterator(statement.iterate(...(message.params as never[])) as IterableIterator<unknown>, columns, arrays)
        const cursor: Cursor = {
          id: 0, columns, iterator, pending: undefined, exhausted: false, returningDml,
        }
        const offset = Number.isFinite(message.offset) && message.offset > 0 ? Math.floor(message.offset) : 0
        let skipped = 0
        while (skipped < offset) {
          const next = cursor.iterator.next()
          if (next.done === true) { cursor.exhausted = true; break }
          skipped += 1
        }
        const count = batchCount(message.maxRows, message.fetchSize)
        const batch = pullRows(cursor, count)
        if (batch.hasMore && message.continuable) {
          const cursorId = nextCursorId++
          cursor.id = cursorId
          cursors.set(cursorId, cursor)
          return {
            id, ok: true, kind: 'execute', columns, rows: batch.rows, hasMore: true, continuation: true, cursorId,
          }
        }
        const fullyConsumed = cursor.exhausted
        closeIterator(cursor)
        const stats = fullyConsumed && returningDml ? returningStats() : {}
        return {
          id, ok: true, kind: 'execute', columns, rows: batch.rows, hasMore: batch.hasMore, continuation: false, ...stats,
        }
      }
      default:
        return fail(new Error('Unknown SQLite runner request.'))
    }
  } catch (error) {
    return fail(error)
  }
}

function shutdownDatabase(): void {
  try { closeAllCursors() } catch { /* best effort */ }
  try { db?.close() } catch { /* best effort */ }
  db = undefined
}

process.on('message', (message: RunnerMessage) => {
  let reply: RunnerReply
  try { reply = handle(message) } catch (error) { reply = { id: message.id, ok: false, error: failurePayload(error) } }
  process.send?.(reply)
  if (message.kind === 'close' && reply.ok) {
    setImmediate(() => { shutdownDatabase(); process.exit(0) })
  }
})

process.on('disconnect', () => {
  shutdownDatabase()
  process.exit(0)
})
