/**
 * Test doubles for the Host domain: a scripted fake connection, an in-memory connection store,
 * a fake credential resolver and a fake adapter. No DSH packages, no drivers.
 */
import {
  DomainError,
  type ConnectionInput, type DatabaseObject, type DbSessionInfo, type EffectiveCapabilities, type ObjectHit, type ResultColumn, type ResultContinuation, type ResultRow,
  type ResultsPreferences, type RoutineObject, type RoutineSource,
  type ServerInfo, type SessionBinding, type TableFacts, type TableObject,
} from '../../src/shared/index.ts'
import type { Adapter, Connection, ExecuteOptions, ExecuteOutcome, MetadataReader, Planner, PlanOutcome, ResolvedConnection, ResultCursor, SessionAdmin, TxControl } from '../../src/host/ports/index.ts'
import {
  bindingKey, ConnectionRegistry, DEFAULT_AI_POLICY, DatabaseService, DEFAULT_LIMITS, ExecutionHistory, PolicyService, ResultStore,
  type ConnectionRecord, type ConnectionStore, type CredentialResolver, type PolicyRepository, type SessionBindingStore,
} from '../../src/host/domain/index.ts'
import { assertPathSafeKey } from './fake-domain.ts'

/** A scripted outcome: a value, an error, or a function of the execute options and the exact SQL. */
export type Scripted = ExecuteOutcome | Error | ((options: ExecuteOptions, sql: string) => Promise<ExecuteOutcome>)

export const TEST_CAPS: EffectiveCapabilities = {
  product: { key: 'mysql+native', engine: 'mysql', flavor: 'native', displayName: 'MySQL', minimumVersion: '8.0' },
  version: '8.4.13', supported: true, stringEscapes: 'backslash', readOnly: false, explainAnalyze: true, planner: 'actual', sessions: true,
}

export function rows(columns: [string, string][], data: ResultRow[]): ExecuteOutcome {
  const cols: ResultColumn[] = columns.map(([name, type]) => Object.freeze({ name, type }))
  return { kind: 'rows', columns: cols, rows: data, truncatedByDriver: false, durationMs: 1 }
}

export function status(affectedRows: number): ExecuteOutcome {
  return { kind: 'status', affectedRows, insertId: null, warnings: 0, durationMs: 1 }
}

/** What a fake source did: the counts it was asked for, the rows it still holds, how often it was closed. */
export interface FakeSourceState {
  readonly fetches: number[]
  remaining: ResultRow[]
  /** The row past the count that proved "more"; the next fetch hands it out first. */
  pending: ResultRow | undefined
  closed: number
}

/**
 * A rows outcome the driver cut at its cap, with the source that continues it (M4 round 14, 续取): the
 * first batch in the outcome, the later ones answered by `fetch` in order — each cut to the count asked
 * for, the one row past it proving "more" — until the last batch says the source is spent.
 */
export function cut(columns: [string, string][], first: ResultRow[], batches: ResultRow[][], kind: ResultContinuation = 'cursor'): { readonly outcome: ExecuteOutcome; readonly state: FakeSourceState } {
  const state: FakeSourceState = { fetches: [], remaining: batches.flat(), pending: undefined, closed: 0 }
  const cursor: ResultCursor = {
    kind,
    fetch: async (count) => {
      state.fetches.push(count)
      const page: ResultRow[] = state.pending === undefined ? [] : [state.pending]
      state.pending = undefined
      while (page.length < count + 1 && state.remaining.length > 0) page.push(state.remaining.shift()!)
      const hasMore = page.length > count
      if (hasMore) state.pending = page.pop()
      return { rows: page, hasMore }
    },
    close: async () => { state.closed += 1 },
  }
  const outcome: ExecuteOutcome = {
    kind: 'rows', columns: columns.map(([name, type]) => Object.freeze({ name, type })), rows: first, truncatedByDriver: true, cursor, durationMs: 1,
  }
  return { outcome, state }
}

/** A statement that never finishes until the runner's signal aborts (then it fails like a killed query). */
export function hang(): Scripted {
  return (options) => new Promise<ExecuteOutcome>((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DomainError('database/cancelled', 'interrupted', {})), { once: true })
  })
}

/**
 * What the fake connection answers to the browse facets; an `Error` is thrown instead. Descriptions and
 * DDL are keyed `${database}.${table}`; a table without an entry answers object-not-found / unsupported.
 */
export interface FakeBrowse {
  readonly databases: readonly DatabaseObject[] | Error
  readonly tables: Readonly<Record<string, readonly TableObject[] | Error>>
  readonly sessions: readonly DbSessionInfo[] | Error
  readonly descriptions?: Readonly<Record<string, TableFacts | Error>>
  readonly ddls?: Readonly<Record<string, string | Error>>
  /** Routines per database name and source per `<database>.<name>` key (M3). */
  readonly routines?: Readonly<Record<string, readonly RoutineObject[] | Error>>
  readonly routineSources?: Readonly<Record<string, RoutineSource | Error>>
  /** Object search hits per trimmed text (M4 round 6); a text without an entry answers nothing. */
  readonly search?: Readonly<Record<string, readonly ObjectHit[] | Error>>
}

export const FAKE_ORDERS: TableFacts = {
  database: 'app', table: 'orders', kind: 'table', engine: 'InnoDB', collation: 'utf8mb4_0900_ai_ci', comment: 'Orders', rowsEstimate: 1200,
  columns: [
    { name: 'id', ordinal: 1, type: 'int', nullable: false, defaultValue: null, extra: 'auto_increment', comment: '', primaryKeyPosition: 1 },
    { name: 'customer_id', ordinal: 2, type: 'int', nullable: false, defaultValue: null, extra: '', comment: '' },
    { name: 'email', ordinal: 3, type: 'varchar(255)', nullable: true, defaultValue: null, extra: '', comment: '' },
  ],
  indexes: [
    { name: 'PRIMARY', kind: 'primary', method: 'BTREE', columns: ['id'], comment: '' },
    { name: 'ux_email', kind: 'unique', method: 'BTREE', columns: ['email'], comment: '' },
  ],
  foreignKeys: [{ name: 'fk_customer', columns: ['customer_id'], referencesDatabase: 'app', referencesTable: 'customers', referencedColumns: ['id'] }],
}

export const FAKE_BROWSE: FakeBrowse = {
  databases: [{ name: 'information_schema', defaultCharacterSet: 'utf8mb3' }, { name: 'mysql', defaultCharacterSet: 'utf8mb4' }, { name: 'app', defaultCharacterSet: 'utf8mb4' }],
  tables: { app: [{ name: 'orders', kind: 'table', engine: 'InnoDB', rowsEstimate: 1200, dataBytes: 65536, indexBytes: 16384, collation: 'utf8mb4_0900_ai_ci', comment: 'Orders' }] },
  sessions: [{ id: 7, user: 'root', host: '172.17.0.1:1', database: 'app', command: 'Sleep', timeSeconds: 3, state: null, statement: null }],
  descriptions: { 'app.orders': FAKE_ORDERS },
  ddls: { 'app.orders': 'CREATE TABLE `orders` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB' },
  routines: { app: [{ name: 'total_orders', kind: 'procedure', comment: 'Sums orders' }, { name: 'order_total', kind: 'function', returns: 'int' }] },
  routineSources: { 'app.total_orders': { source: 'CREATE DEFINER=`root`@`%` PROCEDURE `total_orders`()\nBEGIN\n  SELECT COUNT(*) FROM orders;\nEND', language: 'SQL' } },
  search: {
    ord: [
      { database: 'app', name: 'orders', kind: 'table' },
      { database: 'app', name: 'total_orders', kind: 'procedure' },
      { database: 'mysql', name: 'orders_audit', kind: 'view' },
    ],
  },
}

export class FakeConnection implements Connection {
  readonly id: string
  readonly calls: { sql: string; options: ExecuteOptions }[] = []
  readonly tx: TxControl
  readonly caps: EffectiveCapabilities
  readonly metadata?: MetadataReader
  readonly sessions?: SessionAdmin
  readonly planner?: Planner
  /** What planner.explain answered, in order (sql → outcome). */
  readonly explainCalls: { sql: string; analyze: boolean }[] = []
  /** The object searches the fake was asked (M4 round 6), as the Domain handed them over: trimmed text and clamped limit. */
  readonly searchCalls: { text: string; limit: number }[] = []
  closed = false
  cancelCalls = 0
  rollbacks = 0
  begins = 0
  commits = 0
  /** Session ids kill() was asked to end (M3). */
  readonly killed: number[] = []
  #inTransaction = false
  #script: Scripted[]
  #plans: (PlanOutcome | Error)[]
  #cancelled: (() => void) | undefined

  constructor(script: Scripted[] = [], caps: Partial<EffectiveCapabilities> = {}, id = 'conn-1', browse?: FakeBrowse, plans: (PlanOutcome | Error)[] = []) {
    this.id = id
    this.#script = [...script]
    this.#plans = [...plans]
    this.caps = Object.freeze({ ...TEST_CAPS, ...caps })
    this.tx = {
      begin: async () => { this.begins += 1; this.#inTransaction = true },
      commit: async () => { this.commits += 1; this.#inTransaction = false },
      rollback: async () => { this.rollbacks += 1; this.#inTransaction = false },
      inTransaction: () => this.#inTransaction,
      refresh: async () => undefined,
    }
    if (browse !== undefined) {
      const answer = <T>(value: T | Error): T => {
        if (value instanceof Error) throw value
        return value
      }
      this.metadata = {
        listDatabases: async () => answer(browse.databases),
        listTables: async (database) => answer(browse.tables[database] ?? new DomainError('database/invalid-request', `No fake tables for ${database}`, { database })),
        describeTable: async (ref) => answer(browse.descriptions?.[`${ref.database}.${ref.table}`]
          ?? new DomainError('database/object-not-found', `No fake description for ${ref.database}.${ref.table}`, { database: ref.database, table: ref.table })),
        getDdl: async (ref) => answer(browse.ddls?.[`${ref.database}.${ref.table}`]
          ?? new DomainError('database/unsupported', `No fake DDL for ${ref.database}.${ref.table}`, { database: ref.database, table: ref.table })),
        listProcedures: async (database) => answer(browse.routines?.[database] ?? []),
        getRoutineSource: async (ref) => answer(browse.routineSources?.[`${ref.database}.${ref.name}`]
          ?? new DomainError('database/object-not-found', `No fake routine source for ${ref.database}.${ref.name}`, { database: ref.database, routine: ref.name })),
        searchObjects: async (text, { limit }) => {
          this.searchCalls.push({ text, limit })
          const hits = browse.search?.[text]
          if (hits instanceof Error) throw hits
          return (hits ?? []).slice(0, limit)
        },
      }
      this.sessions = {
        list: async () => answer(browse.sessions),
        kill: async (id) => {
          const sessions = browse.sessions instanceof Error ? [] : browse.sessions
          if (!sessions.some((session) => session.id === id)) {
            throw new DomainError('database/object-not-found', `No fake session ${id}`, { sessionId: id })
          }
          this.killed.push(id)
        },
      }
    }
    this.planner = {
      explain: async (sql, { analyze }) => {
        this.explainCalls.push({ sql, analyze })
        const next = this.#plans.shift()
        if (next === undefined) throw new Error(`fake connection: no scripted plan for ${JSON.stringify(sql)}`)
        if (next instanceof Error) throw next
        return next
      },
    }
  }

  get executed(): readonly string[] {
    return this.calls.map((call) => call.sql)
  }

  async execute(sql: string, options: ExecuteOptions): Promise<ExecuteOutcome> {
    this.calls.push({ sql, options })
    if (options.transactionEffect === 'begin') this.#inTransaction = true
    if (options.transactionEffect === 'end') this.#inTransaction = false
    const next = this.#script.shift()
    if (next === undefined) throw new Error(`fake connection: no scripted outcome for ${JSON.stringify(sql)}`)
    if (next instanceof Error) throw next
    if (typeof next === 'function') return next(options, sql)
    return next
  }

  /** The next execute() hangs until the statement is cancelled, like a real driver under KILL QUERY. */
  hangUntilCancelled(): Promise<void> {
    return new Promise((resolve) => {
      this.#script.push((options) => new Promise<ExecuteOutcome>((_resolve, reject) => {
        this.#cancelled = () => { reject(new DomainError('database/cancelled', 'interrupted', {})); resolve() }
        // Mirror the real adapter: an aborted signal stops the statement from a second connection.
        options.signal.addEventListener('abort', () => { this.cancelCalls += 1; this.#cancelled?.() }, { once: true })
      }))
    })
  }

  async cancel(): Promise<void> {
    this.cancelCalls += 1
    this.#cancelled?.()
  }

  async serverInfo(): Promise<ServerInfo> {
    return { product: 'MySQL', version: this.caps.version, flavor: 'native', supported: true, minimumVersion: '8.0', stringEscapes: 'backslash' }
  }

  async effectiveCapabilities(): Promise<EffectiveCapabilities> {
    return this.caps
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

export class InMemoryConnectionStore implements ConnectionStore {
  readonly records = new Map<string, ConnectionRecord>()

  async list(): Promise<readonly ConnectionRecord[]> { return [...this.records.values()] }
  async get(id: string): Promise<ConnectionRecord | undefined> { return this.records.get(id) }
  async put(record: ConnectionRecord): Promise<void> { this.records.set(record.id, record) }
  async delete(id: string): Promise<boolean> { return this.records.delete(id) }
}

export class FakeCredentials implements CredentialResolver {
  readonly values: Map<string, string>
  readonly stored: [string, string][] = []
  readonly removed: string[] = []

  constructor(values: Record<string, string> = {}) {
    this.values = new Map(Object.entries(values))
  }

  async resolve(ref: string): Promise<string | undefined> { return this.values.get(ref) }
  async configured(ref: string): Promise<boolean> { return this.values.has(ref) }
  async store(ref: string, value: string): Promise<void> { this.stored.push([ref, value]); this.values.set(ref, value) }
  async remove(ref: string): Promise<void> { this.removed.push(ref); this.values.delete(ref) }
}

export class FakeAdapter implements Adapter {
  readonly engine = 'mysql' as const
  readonly flavors = ['native', 'oceanbase'] as const
  readonly connections: FakeConnection[] = []
  lastResolved: ResolvedConnection | undefined
  #script: Scripted[]
  #caps: Partial<EffectiveCapabilities>
  #browse: FakeBrowse | undefined
  #plans: (PlanOutcome | Error)[]

  constructor(script: Scripted[] = [], caps: Partial<EffectiveCapabilities> = {}, browse?: FakeBrowse, plans: (PlanOutcome | Error)[] = []) {
    this.#script = script
    this.#caps = caps
    this.#browse = browse
    this.#plans = plans
  }

  async connect(resolved: ResolvedConnection): Promise<Connection> {
    this.lastResolved = resolved
    const connection = new FakeConnection(this.#script, this.#caps, `conn-${this.connections.length + 1}`, this.#browse, this.#plans)
    this.connections.push(connection)
    return connection
  }
}

export class InMemoryPolicyRepository implements PolicyRepository {
  saved: unknown
  async save(next: unknown): Promise<void> { this.saved = next }
}

export const TEST_RECORD: ConnectionRecord = {
  id: 'c1', name: 'test', engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: 3308, user: 'root', database: 'test',
  auth: { kind: 'env', passwordRef: 'DC_DB_TEST_PASSWORD' }, tls: 'unverified', readOnly: false, revision: 1, createdAt: 0, updatedAt: 0,
}

export const TEST_INPUT: ConnectionInput = {
  name: 'test', engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: 3308, user: 'root', database: 'test',
  auth: { kind: 'env', passwordRef: 'DC_DB_TEST_PASSWORD' }, tls: 'unverified', readOnly: false,
}

export interface HarnessOptions {
  readonly script?: Scripted[]
  readonly caps?: Partial<EffectiveCapabilities>
  readonly limits?: Partial<typeof DEFAULT_LIMITS>
  readonly ttlMs?: number
  readonly now?: () => number
  readonly record?: ConnectionRecord
  /** Gives the fake connections their browse facets (metadata / sessions). */
  readonly browse?: FakeBrowse
  /** Scripted EXPLAIN outcomes, in order (agent explain tests). */
  readonly plans?: (PlanOutcome | Error)[]
  /** An in-memory binding store, so conversation bindings survive like the real storage domain. */
  readonly bindings?: boolean
  /** The execution history (M4 round 6, D29); absent, as in every older test, nothing is recorded. */
  readonly history?: ExecutionHistory
  /** The result-set preferences provider (M4 round 14); absent, runs fetch and cut at `limits.maxRows`, as before. */
  readonly resultsOptions?: () => Promise<ResultsPreferences | null | undefined>
}

export class InMemoryBindingStore implements SessionBindingStore {
  readonly records = new Map<string, { sessionId: string; connectionId: string; boundAt: number; database: string | null; role: 'primary' | 'comparison' }>()
  async list(): Promise<readonly SessionBinding[]> { return [...this.records.values()] }
  /** Keyed like the real store, and checked like it too: DSH's per-record unit refuses a key that is not path-safe. */
  async put(record: SessionBinding) {
    const key = bindingKey(record.sessionId, record.connectionId)
    assertPathSafeKey('ai_sessions', key)
    this.records.set(key, { ...record })
  }
  async remove(sessionId: string, connectionId: string) {
    const key = bindingKey(sessionId, connectionId)
    assertPathSafeKey('ai_sessions', key)
    this.records.delete(key)
  }
}

export async function makeHarness(options: HarnessOptions = {}) {
  const store = new InMemoryConnectionStore()
  await store.put(options.record ?? TEST_RECORD)
  const credentials = new FakeCredentials({ DC_DB_TEST_PASSWORD: 'secret' })
  const adapter = new FakeAdapter(options.script ?? [], options.caps ?? {}, options.browse, options.plans ?? [])
  const registry = new ConnectionRegistry({ store, credentials, adapters: { resolve: () => adapter }, newId: () => 'new-connection' })
  const policy = new PolicyService(DEFAULT_AI_POLICY, new InMemoryPolicyRepository())
  const results = new ResultStore({ ttlMs: options.ttlMs, now: options.now })
  const bindingStore = options.bindings ? new InMemoryBindingStore() : undefined
  const service = new DatabaseService({
    connections: registry, policy, limits: { ...DEFAULT_LIMITS, ...options.limits }, results, newId: () => 'run-1', now: options.now,
    bindingStore, history: options.history, resultsOptions: options.resultsOptions,
  })
  return { service, store, credentials, adapter, results, policy, bindingStore, sources: service.resultSources }
}

export async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of stream) out.push(item)
  return out
}

/** Drains one manual run to its final event. (Also sidesteps a strip-types parser quirk with `collect(service.runManual(...))`.) */
export function runAll(service: DatabaseService, caller: Parameters<DatabaseService['runManual']>[0], req: Parameters<DatabaseService['runManual']>[1]): Promise<import('../../src/shared/index.ts').RunEvent[]> {
  return collect(service.runManual(caller, req, new AbortController().signal))
}
