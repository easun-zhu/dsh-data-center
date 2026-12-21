/**
 * SQLite connection (design §7.2, facts from S5 and scripts/probe-node-sqlite-api.mjs):
 *  - every statement runs in a child process (runner.ts) over IPC; cancel kills that process and the next
 *    query forks a replacement that reopens the file — an in-memory database is lost by that, and the
 *    adapter says so in the cancel error;
 *  - integers arrive as BigInt (never rounded) and are handed on as strings, binary as tagged hex, REAL as
 *    number, exactly the ResultCell contract of the other adapters;
 *  - metadata comes from `sqlite_master` and `PRAGMA table_info / index_list / index_info / foreign_key_list`;
 *    a single database `main` is listed; there are no sessions and no routines;
 *  - `EXPLAIN QUERY PLAN` is the planner (estimated only); string escapes are `standard` (no backslash
 *    escapes in SQLite literals);
 *  - opening a path that does not exist is refused (SQLite would silently create an empty file).
 */
import {
  DomainError, compareVersions, parseVersion, quoteIdentifier,
  type DatabaseObject, type EffectiveCapabilities, type ForeignKeyObject, type IndexKind, type IndexObject, type ObjectHit,
  type ResultCell, type ResultColumn, type ResultRow, type ServerInfo, type TableFacts, type TableObject, type TableRef,
} from '../../../shared/index.ts'
import { likePattern, type Connection, type ExecuteOptions, type ExecuteOutcome, type MetadataReader, type Planner, type ResolvedConnection, type ResultCursor, type TxControl } from '../../ports/index.ts'
import { ABORTED, mapRunnerError } from './errors.ts'
import { SqliteProcessClient, type RunnerColumns } from './process.ts'

const PRODUCT = { key: 'sqlite+native', engine: 'sqlite' as const, flavor: 'native' as const, displayName: 'SQLite', minimumVersion: '3.45' }
const BUSY_TIMEOUT_MS = 5000

function cancelled(memory: boolean): DomainError {
  return new DomainError('database/cancelled', 'The statement was cancelled.', memory ? { memory: true, lostInMemoryDatabase: true } : {})
}

function text(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const string = String(value)
  return string === '' ? undefined : string
}

function number(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Driver rows are already ResultCell-shaped (runner.toCell); freeze them for the store. */
function toResultRow(row: readonly unknown[]): ResultRow {
  return Object.freeze([...row] as ResultCell[]) as ResultRow
}

/** Rows of a PRAGMA / catalog read keyed by column name, the way the folds below read them. */
function recordsOf(outcome: RunnerColumns): Record<string, unknown>[] {
  return outcome.rows.map((row) => Object.fromEntries(outcome.columns.map((column, index) => [column.name, row[index]])))
}

/**
 * One row per `PRAGMA index_list` entry folded with its `index_info` columns. SQLite's `origin` says why the
 * index exists: `pk` (a WITHOUT ROWID primary key), `u` (a UNIQUE constraint), `c` (CREATE INDEX).
 */
function indexObject(list: Record<string, unknown>, columns: readonly (string | null)[]): IndexObject {
  const origin = String(list.origin ?? 'c')
  const kind: IndexKind = origin === 'pk' ? 'primary' : Number(list.unique) === 1 ? 'unique' : 'nonUnique'
  return Object.freeze({
    name: String(list.name), kind, method: 'BTREE', columns: Object.freeze(columns.filter((column): column is string => column !== null)),
    comment: '', ...(Number(list.partial) === 1 ? { partial: true } : {}),
  })
}

/** `PRAGMA foreign_key_list` rows (one per constraint column) folded into one object per constraint id. */
function foreignKeys(rows: readonly Record<string, unknown>[]): ForeignKeyObject[] {
  const out: { id: number; columns: string[]; referencesTable: string; referencedColumns: string[] }[] = []
  for (const row of rows) {
    const id = Number(row.id ?? 0)
    let key = out.find((candidate) => candidate.id === id)
    if (key === undefined) {
      key = { id, columns: [], referencesTable: String(row.table ?? ''), referencedColumns: [] }
      out.push(key)
    }
    const from = text(row.from)
    const to = text(row.to)
    if (from !== undefined) key.columns.push(from)
    if (to !== undefined) key.referencedColumns.push(to)
  }
  return out.map((key) => Object.freeze({
    name: `fk_${key.id}`, columns: Object.freeze(key.columns), referencesDatabase: 'main',
    referencesTable: key.referencesTable, referencedColumns: Object.freeze(key.referencedColumns),
  } satisfies ForeignKeyObject))
}

export class SqliteConnection implements Connection {
  readonly id: string
  readonly tx: TxControl
  readonly metadata: MetadataReader
  readonly planner: Planner
  readonly #resolved: ResolvedConnection
  readonly #client: SqliteProcessClient
  readonly #path: string
  readonly #version: string
  /** true after BEGIN, false after COMMIT/ROLLBACK, undefined ("ask the runner") after anything else. */
  #inTransaction: boolean | undefined = undefined
  #caps: EffectiveCapabilities | undefined
  #closed = false
  /** Statements kept mid-iteration for 续取 (M4 round 14); the next statement on this connection resets them (SQLite locks a table with an open read to a write on the same connection). */
  readonly #cursors = new Set<number>()

  private constructor(resolved: ResolvedConnection, client: SqliteProcessClient, path: string, version: string) {
    this.#resolved = resolved
    this.#client = client
    this.#path = path
    this.#version = version
    this.id = resolved.id
    const query = async (sql: string, params: readonly unknown[] = [], signal?: AbortSignal): Promise<RunnerColumns> => {
      try {
        return await this.#client.query(sql, { params, signal })
      } catch (error) {
        throw mapRunnerError(error, { path })
      }
    }
    this.metadata = {
      // SQLite has no catalog of databases: `main` is the one the connection opened (ATTACH is not a workbench gesture).
      listDatabases: async () => [Object.freeze({ name: 'main', defaultCharacterSet: 'UTF-8' } satisfies DatabaseObject)],
      listTables: async (database) => {
        if (database !== 'main') return []
        const outcome = await query("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name")
        return outcome.rows.map((row) => Object.freeze({
          name: String(row[0]), kind: row[1] === 'view' ? 'view' as const : 'table' as const,
          ...(row[1] === 'view' ? {} : { engine: 'sqlite' }),
        } satisfies TableObject))
      },
      // Tables and views of the one database (M4 round 6); SQLite has no routines. The escape character is
      // spelled out because a bare LIKE has none in SQLite, and a SQLite string literal is taken as written.
      searchObjects: async (text, { limit }) => {
        const pattern = likePattern(text, '\\')
        const outcome = await query(
          "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ESCAPE '\\' AND name LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?",
          [pattern, limit],
        )
        return outcome.rows.map((row) => Object.freeze({
          database: 'main', name: String(row[0]), kind: row[1] === 'view' ? 'view' as const : 'table' as const,
        }) satisfies ObjectHit)
      },
      describeTable: async (ref) => {
        const head = (await query("SELECT type FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')", [ref.table])).rows[0]
        if (head === undefined) {
          throw new DomainError('database/object-not-found', `Table "${ref.table}" was not found, or the account cannot see it.`, { database: 'main', table: ref.table })
        }
        const quoted = quoteIdentifier('sqlite', ref.table)
        const info = (await query(`PRAGMA table_info(${quoted})`)).rows
        const columns = info.map((row) => {
          const pk = number(row[5]) ?? 0
          return Object.freeze({
            name: String(row[1]), ordinal: (number(row[0]) ?? 0) + 1, type: String(row[2] ?? ''),
            // An INTEGER PRIMARY KEY is not null by construction even when the declaration does not say so.
            nullable: Number(row[3]) === 0 && pk === 0,
            defaultValue: text(row[4]) ?? null, extra: '', comment: '',
            ...(pk === 0 ? {} : { primaryKeyPosition: pk }),
          })
        })
        const list = recordsOf(await query(`PRAGMA index_list(${quoted})`))
        const indexes: IndexObject[] = []
        for (const entry of list) {
          const details = recordsOf(await query(`PRAGMA index_info(${quoteIdentifier('sqlite', String(entry.name))})`))
          indexes.push(indexObject(entry, details.map((row) => text(row.name) ?? null)))
        }
        // A rowid table's INTEGER PRIMARY KEY is the rowid itself: no index lists it, but it locates a row.
        if (!indexes.some((index) => index.kind === 'primary') && columns.some((column) => column.primaryKeyPosition !== undefined)) {
          const pkColumns = columns.filter((column) => column.primaryKeyPosition !== undefined)
            .sort((left, right) => (left.primaryKeyPosition ?? 0) - (right.primaryKeyPosition ?? 0)).map((column) => column.name)
          indexes.unshift(Object.freeze({ name: 'PRIMARY', kind: 'primary', method: 'BTREE', columns: Object.freeze(pkColumns), comment: '' } satisfies IndexObject))
        }
        const foreignKeysRows = recordsOf(await query(`PRAGMA foreign_key_list(${quoted})`))
        return Object.freeze({
          database: 'main', table: ref.table, kind: head[0] === 'view' ? 'view' as const : 'table' as const, comment: '',
          columns: Object.freeze(columns), indexes: Object.freeze(indexes), foreignKeys: Object.freeze(foreignKeys(foreignKeysRows)),
        } satisfies TableFacts)
      },
      getDdl: async (ref) => {
        const row = (await query("SELECT sql FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')", [ref.table])).rows[0]
        const ddl = text(row?.[0])
        if (ddl === undefined) throw new DomainError('database/unsupported', `The server returned no DDL for "${ref.table}".`, { database: 'main', table: ref.table })
        return ddl.endsWith(';') ? ddl : `${ddl};`
      },
    }
    this.planner = {
      explain: async (sql, { analyze, signal }) => {
        if (analyze) throw new DomainError('database/version-unsupported', 'SQLite has no EXPLAIN ANALYZE; ask for the estimated plan.', { capability: 'explainAnalyze' })
        const started = Date.now()
        const outcome = await query(`EXPLAIN QUERY PLAN ${sql}`, [], signal)
        const plan = outcome.rows.map((row) => String(row[3] ?? '')).join('\n')
        return { format: 'text', plan, durationMs: Date.now() - started }
      },
    }
    this.tx = {
      begin: async () => { await query('BEGIN'); this.#inTransaction = true },
      commit: async () => { await query('COMMIT'); this.#inTransaction = false },
      rollback: async () => { await query('ROLLBACK'); this.#inTransaction = false },
      inTransaction: () => this.#inTransaction === true,
      refresh: async () => { this.#inTransaction = await this.#client.transaction() },
    }
  }

  static async open(resolved: ResolvedConnection, signal?: AbortSignal): Promise<SqliteConnection> {
    signal?.throwIfAborted()
    const path = resolved.path ?? resolved.database ?? ''
    if (path === '') throw new DomainError('database/invalid-request', 'SQLite needs a database file.', { field: 'database' })
    const client = new SqliteProcessClient(path, { readOnly: resolved.readOnly })
    try {
      const version = await client.open({ readOnly: resolved.readOnly, signal })
      return new SqliteConnection(resolved, client, path, version)
    } catch (error) {
      await client.close().catch(() => undefined)
      throw mapRunnerError(error, { path })
    }
  }

  async execute(sql: string, options: ExecuteOptions): Promise<ExecuteOutcome> {
    const started = Date.now()
    if (this.#cursors.size > 0) await this.#closeCursors()
    // A plain read (the classifier's `transactionEffect: 'none'`) goes through a kept cursor (M4 round 14,
    // 续取): the first batch is pulled now and the statement stays mid-iteration in the runner when it was
    // cut, so the Domain pulls later batches from it. Everything else takes the capped query.
    if (options.transactionEffect === 'none' && options.params === undefined) {
      const cursorRead = await this.#cursorRead(sql, options, started)
      if (cursorRead !== undefined) return cursorRead
    }
    // The cap is the runner's: it steps the statement lazily and stops one row past it (design §8 止读).
    const outcome = await this.#race(this.#client.query(sql, { params: options.params, maxRows: options.maxRows }), options.signal)
    const durationMs = Date.now() - started
    this.#noteTransaction(options.transactionEffect)
    if (outcome.columns.length > 0) {
      const columns: ResultColumn[] = outcome.columns.map((column) => Object.freeze({ name: column.name, type: column.type }))
      // The runner hands over one row past the cap when it cut; the row the store never sees is the proof of "more".
      return { kind: 'rows', columns: Object.freeze(columns), rows: outcome.rows.slice(0, options.maxRows).map(toResultRow), truncatedByDriver: outcome.truncated, durationMs }
    }
    return { kind: 'status', affectedRows: outcome.affectedRows ?? 0, insertId: outcome.insertId ?? null, durationMs }
  }

  /** The kept-cursor road; undefined when the statement has no result set at all (then the query road reports it). */
  async #cursorRead(sql: string, options: ExecuteOptions, started: number): Promise<ExecuteOutcome | undefined> {
    let cursorId: number
    let columns: readonly { readonly name: string; readonly type: string }[]
    try {
      const opened = await this.#race(this.#client.openCursor(sql), options.signal)
      cursorId = opened.cursorId
      columns = opened.columns
    } catch (error) {
      if (error instanceof DomainError && error.details.code === 'DC_NO_RESULT_SET') return undefined
      throw error
    }
    const first = await this.#race(this.#client.fetchCursor(cursorId, options.maxRows), options.signal)
    const frozen: ResultColumn[] = columns.map((column) => Object.freeze({ name: column.name, type: column.type }))
    const outcome: ExecuteOutcome = {
      kind: 'rows', columns: Object.freeze(frozen), rows: first.rows.map(toResultRow), truncatedByDriver: first.hasMore, durationMs: Date.now() - started,
    }
    if (!first.hasMore) return outcome
    const client = this.#client
    this.#cursors.add(cursorId)
    return {
      ...outcome,
      cursor: {
        kind: 'cursor',
        // The runner is not cancelled for a stopped fetch: the batch is small, and a kill would take every
        // cursor of the connection with it. The Domain stops between batches instead.
        fetch: async (count) => {
          try {
            const batch = await client.fetchCursor(cursorId, count)
            if (!batch.hasMore) this.#cursors.delete(cursorId)
            return { rows: batch.rows.map(toResultRow), hasMore: batch.hasMore }
          } catch (error) {
            // A closed or lost cursor (the runner was killed) is gone from the runner too.
            if (!(error instanceof DomainError && error.code === 'database/connection-lost')) this.#cursors.delete(cursorId)
            throw mapRunnerError(error, { path: this.#path })
          }
        },
        close: async () => { this.#cursors.delete(cursorId); await client.closeCursor(cursorId).catch(() => undefined) },
      },
    }
  }

  async #closeCursors(): Promise<void> {
    const open = [...this.#cursors]
    this.#cursors.clear()
    for (const cursorId of open) await this.#client.closeCursor(cursorId).catch(() => undefined)
  }

  /** Kills the runner process; the running statement stops at once and the next query forks a replacement. */
  async cancel(): Promise<void> {
    if (this.#closed) return
    this.#client.kill()
    // A fresh process has no transaction: the next refresh() settles the truth again.
    this.#inTransaction = undefined
  }

  async serverInfo(): Promise<ServerInfo> {
    return Object.freeze({
      product: PRODUCT.displayName, version: this.#version, flavor: this.#resolved.flavor,
      supported: compareVersions(parseVersion(this.#version), parseVersion(PRODUCT.minimumVersion)) >= 0,
      minimumVersion: PRODUCT.minimumVersion, versionComment: `Node.js node:sqlite (${BUSY_TIMEOUT_MS / 1000}s busy timeout)`,
      stringEscapes: 'standard',
    })
  }

  async effectiveCapabilities(): Promise<EffectiveCapabilities> {
    if (this.#caps !== undefined) return this.#caps
    const info = await this.serverInfo()
    this.#caps = Object.freeze({
      product: this.#resolved.product, version: info.version, supported: info.supported, stringEscapes: 'standard',
      readOnly: this.#resolved.readOnly, explainAnalyze: false, planner: 'estimated', sessions: false,
    })
    return this.#caps
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#client.close()
  }

  async #race<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      work.catch(() => undefined)
      await this.cancel()
      throw cancelled(this.#client.memory)
    }
    let onAbort: () => void = () => undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(ABORTED)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([work, aborted])
    } catch (error) {
      if (error === ABORTED || signal.aborted) {
        work.catch(() => undefined)
        await this.cancel()
        throw cancelled(this.#client.memory)
      }
      throw mapRunnerError(error, { path: this.#path })
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  #noteTransaction(effect: ExecuteOptions['transactionEffect']): void {
    if (effect === 'begin') this.#inTransaction = true
    else if (effect === 'end') this.#inTransaction = false
    else if (effect === 'unknown') this.#inTransaction = undefined
  }
}
