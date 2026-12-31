/**
 * A deterministic DriverPack used by Host/runtime tests. Its SQL surface is intentionally tiny:
 * SELECT yields generated rows, commands yield a status result, and special markers simulate slow,
 * hanging, failing and cancellable drivers.
 */
import { buildBatchInsert, buildSimpleEdit } from '@dsh-data-center/driver-sdk/runtime'
import type {
  CatalogFacet, ConnectionDraft, ConnectRequest, ContinueRequest, DialectRuntime, DriverContribution, DriverError,
  DriverManifest, DriverSession, DriverSessionFacets, EditBuildRequest, EditPlan, ExecuteRequest, PlanOutcome, ProbeResult, ProductRuntime,
  RowsChunk, ResultSet, ServerSession, SessionAdminFacet, StatementOutcome, TransactionFacet, ValueCodec,
} from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, IndexInfo, LogicalType, ObjectDescription, ObjectRef } from '@dsh-data-center/driver-sdk/wire'

export interface FakeBehavior {
  readonly slowMs?: number
  readonly ignoreCancel?: boolean
  readonly failWith?: Error
  readonly closeHangs?: boolean
  /** Transaction/facet calls that intentionally ignore signals to exercise runtime deadlines. */
  readonly commitHangs?: boolean
  readonly rollbackHangs?: boolean
  readonly cursorCloseHangs?: boolean
  /** The dial never settles (and ignores its signal): exercises the connect timeout and late-close paths. */
  readonly connectHangs?: boolean
  readonly connectError?: Error
  readonly probeFail?: boolean
  readonly probeHangs?: boolean
  /** Fault matrix: return wire values that violate the SDK schemas. */
  readonly invalidProbe?: boolean
  readonly invalidOutcome?: boolean
  readonly invalidChunk?: boolean
  readonly invalidCatalog?: boolean
  readonly invalidPlan?: boolean
  /** Fault matrix: the driver-owned classifier itself is broken. */
  readonly classifyThrows?: boolean
  readonly classifyMalformed?: boolean
  readonly rows?: number
  readonly serverSessions?: readonly ServerSession[]
  readonly killSessionError?: Error
  readonly failOnExecuteCall?: number
  /** Vendor code carried by the failOnExecuteCall error; the fake classifier maps it like a real driver. */
  readonly failWithCode?: string
  readonly describe?: Partial<ObjectDescription>
  readonly plan?: PlanOutcome
  /** UPDATE/DELETE report zero affected rows: the located row no longer matches (optimistic conflict). */
  readonly editAffectsZero?: boolean
  /** Override the fake DML affected-row count to exercise "not exactly one row" rollback paths. */
  readonly editAffectedRows?: number
  /** `CALL MULTI` yields two rows results (the second continuable through `next()`) plus OUT parameters and a notice. */
  readonly multiResult?: boolean
  /** Every chunk the continuation returns carries a warning. */
  readonly chunkWarnings?: boolean
  /** `fetch()` fails on the `failOnFetchCall`-th call. */
  readonly failOnFetchCall?: number
  /** Modes `session.kill` declares (manifest and probe); default both `cancel` and `terminate`. */
  readonly killModes?: readonly ('cancel' | 'terminate')[]
  /** Omit `buildBatch` from the edit facet: the Host must fall back to one statement per insert. */
  readonly noBuildBatch?: boolean
}

const AUTHORING = {
  version: 2 as const, editorLanguageId: 'sql', identifierQuote: '"' as const, stringQuote: "'" as const,
  extraStringQuotes: [] as readonly string[], stringEscape: 'standard' as const, escapeStringPrefixes: [] as readonly string[],
  lineComments: ['--'], lineCommentRequiresWhitespace: false, blockComments: [{ start: '/*', end: '*/', nested: false }],
  executableComments: [] as readonly string[], supportsDollarQuote: false, batchTerminator: '',
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF'],
  statementCategories: {
    SELECT: 'read' as const, VALUES: 'read' as const, SHOW: 'read' as const, WITH: 'read' as const, EXPLAIN: 'explain' as const,
    INSERT: 'insert' as const, UPDATE: 'update' as const, DELETE: 'delete' as const, CREATE: 'create' as const,
    ALTER: 'alter' as const, DROP: 'drop' as const, BEGIN: 'transaction' as const, COMMIT: 'transaction' as const, ROLLBACK: 'transaction' as const,
  },
  lockingReadPatterns: [] as readonly string[], writingReadPatterns: [] as readonly string[], implicitCommitKeywords: [] as readonly string[],
  keywords: ['SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE', 'BEGIN', 'COMMIT', 'ROLLBACK'],
  literals: {
    booleanLiteral: 'keywords' as const, bytesLiteral: { kind: 'hex-string' as const }, arrayLiteral: 'json-text' as const,
    timestampLiteral: 'bare' as const, timestamptzLiteral: 'bare' as const, intervalLiteral: 'unit-text' as const, jsonLiteral: 'text' as const,
  },
}

export interface FakeDriverState {
  readonly runtime: FakeRuntime
  contribution: DriverContribution
}

export function createFakeDriver(productId = 'fake', behavior: FakeBehavior = {}): FakeDriverState {
  const runtime = new FakeRuntime(productId, behavior)
  const killModes = [...(behavior.killModes ?? ['cancel', 'terminate' as const])]
  const manifest: DriverManifest = {
    apiVersion: 3, id: 'fake' as never, version: '1.0.0', label: { zh: '测试驱动', en: 'Fake driver' },
    products: [{
      id: productId as never, label: { zh: '测试产品', en: 'Fake product' }, namespaces: [{ key: 'database', label: '数据库' }],
      fields: [
        { key: 'database', label: { zh: '数据库', en: 'Database' }, kind: 'text', role: 'database' },
        { key: 'host', label: 'Host', kind: 'text', role: 'host', default: 'localhost', required: true },
        { key: 'port', label: 'Port', kind: 'integer', default: 1234, min: 1, max: 65535 },
      ],
      secretSlots: [{ key: 'password', label: 'Password', required: false }], authoring: AUTHORING,
      features: {
        'query.execute': { available: true }, 'query.cancel': { available: true, limits: { mode: 'protocol' } },
        'result.continue': { available: true, limits: { mode: 'cursor', nextResultSet: true } },
        'transaction.managed': { available: true, limits: { isolations: ['read-committed'], savepoints: false, readOnlyBegin: false } },
        'catalog.browse': { available: true }, 'catalog.ddl': { available: true }, 'catalog.search': { available: true },
        'planner.estimated': { available: true }, 'planner.analyze': { available: true }, 'data.edit': { available: true },
        'session.list': { available: true }, 'session.kill': { available: true, limits: { modes: killModes } },
      },
    }],
  }
  const contribution: DriverContribution = { manifest, load: async () => runtime }
  return { runtime, contribution }
}

export const FAKE_DIALECT: DialectRuntime = {
  quoteIdentifier: (name) => `"${name.replaceAll('"', '""')}"`,
  qualify: (ref: ObjectRef) => [...ref.namespace, ref.name].map((part) => `"${part.replaceAll('"', '""')}"`).join('.'),
  placeholder: (index) => `$${index}`,
  paginateRead: (sql, limit, offset) => `SELECT * FROM (${sql}) AS "dc_page" LIMIT ${limit + 1} OFFSET ${offset}`,
  // Like the real dialects, an opaque value has no faithful literal: the export writer writes NULL.
  literal: (value: CellValue) => value.kind === 'null' ? 'NULL' : value.kind === 'text' ? `'${value.value.replaceAll("'", "''")}'` : value.kind === 'number' || value.kind === 'int64' || value.kind === 'decimal' ? (value as { value: string | number }).value.toString() : value.kind === 'opaque' ? undefined : `'${value.kind}'`,
}

export class FakeRuntime implements ProductRuntime {
  readonly #productId: string
  readonly #behavior: FakeBehavior
  readonly opened: FakeSession[] = []
  readonly killedSessionIds: (string | number)[] = []
  readonly valueCodec: ValueCodec = {
    decode(raw, column) {
      if (raw === null || raw === undefined) return { kind: 'null' }
      if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
      if (typeof raw === 'bigint') return { kind: 'int64', value: raw.toString() }
      if (typeof raw === 'number') return column.logicalType === 'integer' ? { kind: 'int64', value: String(raw) } : { kind: 'number', value: raw }
      if (typeof raw === 'string') {
        if (column.logicalType === 'integer') return { kind: 'int64', value: raw }
        if (column.logicalType === 'decimal') return { kind: 'decimal', value: raw }
        if (column.logicalType === 'json') return { kind: 'json', raw }
        return { kind: 'text', value: raw }
      }
      if (raw instanceof Uint8Array) return { kind: 'bytes', base64: Buffer.from(raw).toString('base64'), length: raw.length }
      return { kind: 'opaque', typeName: column.nativeType, display: JSON.stringify(raw) }
    },
    encode(value) {
      switch (value.kind) {
        case 'null': return null
        case 'bool': return value.value
        case 'number': return value.value
        case 'int64': return BigInt(value.value)
        case 'decimal': return value.value
        case 'text': case 'temporal': return value.value
        case 'bytes': return Buffer.from(value.base64, 'base64')
        case 'json': return value.raw
        case 'array': return value.value
        default: throw new Error('opaque and special values are read-only')
      }
    },
  }
  constructor(productId = 'fake', behavior: FakeBehavior = {}) { this.#productId = productId; this.#behavior = behavior }
  async validateConnection(input: ConnectionDraft) { return input.options.host === 'invalid' ? [{ path: 'host', message: 'invalid host' }] : [] }
  async connect(request: ConnectRequest): Promise<DriverSession> {
    if (this.#behavior.connectHangs === true) return await new Promise<DriverSession>(() => undefined)
    if (this.#behavior.connectError !== undefined) throw this.#behavior.connectError
    const session = new FakeSession(request, this.#productId, this.#behavior, this.killedSessionIds)
    this.opened.push(session)
    return session
  }
  classifyError(error: unknown): DriverError {
    if (this.#behavior.classifyThrows === true) throw new Error('classifier is broken')
    if (this.#behavior.classifyMalformed === true) return { kind: 'mystery', message: 42 } as unknown as DriverError
    const candidate = error as { code?: string; errno?: number; message?: string; name?: string } | undefined
    const message = candidate?.message ?? String(error)
    if (candidate?.name === 'AbortError' || candidate?.code === 'DC_CANCELLED') return { kind: 'cancelled', message, retryable: false }
    if (candidate?.code === '23505') return { kind: 'constraint', message, driverCode: candidate.code, retryable: false, details: { constraint: 'items_pkey', table: 'items', column: 'id' } }
    if (candidate?.code === '233' || candidate?.code === '08006') return { kind: 'disconnect', message, driverCode: candidate.code, retryable: false }
    if (candidate?.code === '42601') return { kind: 'syntax', message, driverCode: candidate.code, retryable: false }
    if (candidate?.code === '42P01') return { kind: 'not-found', message, driverCode: candidate.code, retryable: false }
    if (candidate?.errno === 1213 || candidate?.code === 'ER_LOCK_DEADLOCK') {
      return { kind: 'transient', message, driverCode: candidate.code ?? 'ER_LOCK_DEADLOCK', sqlState: '40001', retryable: true }
    }
    return { kind: 'unknown', message, retryable: false }
  }
}

export class FakeSession implements DriverSession {
  readonly request: ConnectRequest
  readonly productId: string
  readonly behavior: FakeBehavior
  readonly executed: ExecuteRequest[] = []
  readonly dialect = FAKE_DIALECT
  readonly authoring = AUTHORING
  closed = false
  cancelCalls = 0
  executeCalls = 0
  commitCalls = 0
  rollbackCalls = 0
  inTransaction = false
  aborted = false
  transactionDisposition: 'committed' | 'implicit-commit' | 'rolled-back' | 'error-rollback' | 'unknown' | undefined
  #hadTransaction = false
  #cursor: { readonly total: number; columns: readonly ColumnMetadata[]; offset: number } | undefined
  #chain: ResultSet[] = []
  fetchCalls = 0
  nextCalls = 0
  #cancelRejectors: ((error?: unknown) => void)[] = []
  readonly continuation
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner
  readonly edit
  readonly sessions: SessionAdminFacet
  readonly facets: DriverSessionFacets
  readonly killed: (string | number)[]
  readonly killedModes: string[] = []

  constructor(request: ConnectRequest, productId: string, behavior: FakeBehavior, killed: (string | number)[] = []) {
    this.request = request; this.productId = productId; this.behavior = behavior
    this.killed = killed
    this.transaction = {
      begin: async () => { this.inTransaction = true; this.aborted = false; this.transactionDisposition = undefined; this.#hadTransaction = true },
      commit: async () => {
        this.commitCalls += 1
        if (this.behavior.commitHangs === true) return await new Promise<never>(() => undefined)
        const tag = this.aborted ? 'ROLLBACK' : 'COMMIT'
        this.inTransaction = false
        this.transactionDisposition = tag === 'ROLLBACK' ? 'rolled-back' : 'committed'
        this.aborted = false
        return { commandTag: tag }
      },
      rollback: async () => {
        this.rollbackCalls += 1
        if (this.behavior.rollbackHangs === true) return await new Promise<void>(() => undefined)
        this.inTransaction = false
        this.transactionDisposition = 'rolled-back'
        this.aborted = false
      },
      status: async () => {
        if (this.inTransaction) return { state: 'open' as const, aborted: this.aborted } as const
        const disposition = this.transactionDisposition
          ?? (this.aborted ? 'error-rollback' as const : this.#hadTransaction ? 'implicit-commit' as const : undefined)
        return disposition === undefined
          ? { state: 'none' as const }
          : disposition === 'unknown'
            ? { state: 'ended' as const, disposition, reason: 'fake transaction outcome is unknown' }
            : { state: 'ended' as const, disposition }
      },
    }
    this.catalog = {
      namespaces: async () => (this.behavior.invalidCatalog === true ? [{} as never] : [{ path: ['main'], isDefault: true }]),
      objects: async (namespace, options) => [{ name: 'items', kind: options.kinds?.includes('view') ? 'view' : 'table', schema: namespace[0] ?? 'main' }],
      describe: async (ref) => ({ ...fakeDescription(ref), ...(this.behavior.describe ?? {}) }),
      ddl: async (ref) => `CREATE TABLE ${ref.namespace.join('.')}.${ref.name} (id INTEGER PRIMARY KEY, name TEXT)`,
      search: async (text, _namespace, _limit, options) => text.toLowerCase().includes('item') ? [{ name: 'items', kind: options.kinds?.includes('view') ? 'view' : 'table' }] : [],
    }
    this.continuation = {
      fetch: async (req: ContinueRequest): Promise<RowsChunk> => {
        this.fetchCalls += 1
        if (this.behavior.failOnFetchCall === this.fetchCalls) throw Object.assign(new Error('fake fetch failed'), { code: '08006' })
        const cursor = this.#cursor
        if (cursor === undefined) throw Object.assign(new Error('The cursor is closed.'), { code: 'DC_CURSOR_CLOSED' })
        if (this.behavior.invalidChunk === true) return { rows: null, hasMore: true } as unknown as RowsChunk
        if (this.behavior.ignoreCancel === true && this.behavior.slowMs !== undefined) await new Promise<void>((resolve) => setTimeout(resolve, this.behavior.slowMs))
        const end = Math.min(cursor.total, cursor.offset + req.maxRows)
        const rows = Array.from({ length: end - cursor.offset }, (_, index) => [this.value(cursor.offset + index)])
        cursor.offset = end
        if (end >= cursor.total) this.#cursor = undefined
        return { rows, hasMore: end < cursor.total, warnings: this.behavior.chunkWarnings === true ? [{ level: 'warning' as const, message: 'fake chunk warning' }] : [] }
      },
      // Later sets of a multi-result statement that `execute` did not reveal come out here.
      next: async () => {
        this.nextCalls += 1
        const set = this.#chain.shift()
        if (set === undefined) return undefined
        if (set.kind === 'rows' && set.hasMore) this.#cursor = { total: 3, columns: set.columns, offset: set.rows.length }
        return set
      },
      close: async () => {
        if (this.behavior.cursorCloseHangs === true) return await new Promise<void>(() => undefined)
        this.#cursor = undefined
          this.#chain = []
      },
    }
    this.planner = {
      explain: async (sql: string, opts: { analyze: boolean }): Promise<PlanOutcome> => {
        if (this.behavior.invalidPlan === true) return { format: 'graph', text: 1 } as unknown as PlanOutcome
        return this.behavior.plan ?? ({ format: 'text', text: `plan(${opts.analyze ? 'analyze' : 'estimate'}): ${sql}`, summary: { text: 'fake plan', estimatedRows: 1 } })
      },
    }
    this.edit = {
      build: async (build: EditBuildRequest): Promise<EditPlan> => buildFakeEdit(build, this.dialect),
      ...(behavior.noBuildBatch === true ? {} : { buildBatch: async (requests: readonly EditBuildRequest[]): Promise<EditPlan> => buildBatchInsert(requests, this.dialect) }),
    }
    this.sessions = {
      list: async () => [...(behavior.serverSessions ?? [
        { id: 1, user: 'tester', host: 'localhost', namespace: 'main', command: 'Sleep', elapsedSeconds: 3, state: 'sleeping', waitEvent: 'idle', self: true },
        { id: 42, user: 'other', host: 'db.local', namespace: 'app', command: 'Query', elapsedSeconds: 12, state: 'running', statement: 'SELECT * FROM items', waitEvent: 'Lock', blockedBy: [1], self: false },
      ])],
      kill: async (id, options) => { if (behavior.killSessionError !== undefined) throw behavior.killSessionError; this.killed.push(id); this.killedModes.push(options.mode) },
    }
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
  }
  value(index: number): CellValue { return { kind: 'int64', value: String(index) } }
  async probe(_signal: AbortSignal): Promise<ProbeResult> {
    if (this.behavior.invalidProbe === true) return {} as unknown as ProbeResult
    if (this.behavior.probeFail === true) throw new Error('probe failed')
    if (this.behavior.probeHangs === true) return await new Promise<ProbeResult>(() => undefined)
    const features = {
      'query.execute': { state: 'supported' as const }, 'query.cancel': { state: 'supported' as const, limits: { mode: 'protocol' } },
      'result.continue': { state: 'supported' as const, limits: { mode: 'cursor', nextResultSet: true } },
      'transaction.managed': { state: 'supported' as const, limits: { isolations: ['read-committed'], savepoints: false, readOnlyBegin: false } },
      'catalog.browse': { state: 'supported' as const }, 'catalog.ddl': { state: 'supported' as const }, 'catalog.search': { state: 'supported' as const },
      'planner.estimated': { state: 'supported' as const }, 'planner.analyze': { state: 'supported' as const }, 'data.edit': { state: 'supported' as const },
      'session.list': { state: 'supported' as const }, 'session.kill': { state: 'supported' as const, limits: { modes: [...(this.behavior.killModes ?? ['cancel', 'terminate' as const])] } },
    }
    return { serverVersion: '1.0.0', features, facts: { readOnlyEnforcement: 'policy-only', stringEscapes: 'standard' } }
  }
  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.executed.push(request)
    this.executeCalls += 1
    if (this.closed) throw new Error('The session is closed.')
    if (this.behavior.failOnExecuteCall === this.executeCalls) throw Object.assign(new Error('fake execute failed'), { code: this.behavior.failWithCode ?? '42601' })
    if (this.behavior.failWith !== undefined) throw this.behavior.failWith
    if (this.behavior.invalidOutcome === true) return { results: [] } as unknown as StatementOutcome
    const sql = request.sql.trim()
    if (sql === 'HANG') return await new Promise<StatementOutcome>(() => undefined)
    if (sql === 'SLOW' || sql === 'SELECT SLOW') {
      if (this.behavior.ignoreCancel === true) {
        if (this.behavior.slowMs !== undefined) await new Promise<void>((resolve) => setTimeout(resolve, this.behavior.slowMs))
      } else {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, this.behavior.slowMs ?? 5000)
          this.#cancelRejectors.push(() => { clearTimeout(timer); reject(Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'DC_CANCELLED' })) })
        })
      }
    }
    const upper = sql.toUpperCase()
    if (upper.startsWith('CALL MULTI') || upper.includes('MULTISETS')) {
      // Two result sets from one statement, both revealed by `execute`: the first is complete, the
      // cursor sits on the second and continues through plain `fetch()`. `SELECT … MULTISETS` is the
      // read-statement spelling an export can run.
      const columns: ColumnMetadata[] = [{ name: 'a', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }]
      const second: ColumnMetadata[] = [{ name: 'm', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }]
      this.#chain = []
      this.#cursor = request.continuable ? { total: 3, columns: second, offset: 1 } : undefined
      return {
        results: [
          { kind: 'rows', columns, rows: [[this.value(1)], [this.value(2)]], hasMore: false, commandTag: 'CALL', warnings: [{ level: 'notice', message: 'first result set' }] },
          { kind: 'rows', columns: second, rows: [[this.value(0)]], hasMore: request.continuable, commandTag: 'SELECT 2', warnings: [] },
        ],
        outParams: { p1: { kind: 'int64', value: '7' } },
      }
    }
    if (upper.startsWith('CALL CHAIN')) {
      // Only the first set is revealed by `execute`; a status result and two more sets come through `next()`.
      const columns: ColumnMetadata[] = [{ name: 'c', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }]
      this.#chain = request.continuable ? [
        { kind: 'status', commandTag: 'INSERT 0 1', affectedRows: 1, warnings: [{ level: 'warning', message: 'routine warning' }] },
        { kind: 'rows', columns, rows: [[this.value(10)]], hasMore: false, commandTag: 'SELECT 2', warnings: [] },
      ] : []
      // hasMore is a data fact: the cursor sits on the first set and yields its remaining row.
      this.#cursor = request.continuable ? { total: 2, columns, offset: 1 } : undefined
      return { results: [{ kind: 'rows', columns, rows: [[this.value(0)]], hasMore: request.continuable, commandTag: 'CALL', warnings: [] }] }
    }
    if (upper.startsWith('SELECT')) {
      if (sql.includes('CELLS') && !sql.includes('LONGCELL')) {
        // Export fixtures: a repeated column name, a JSON document with a big integer, a formula-like
        // text (`-5` on the second row is a plain number and must stay unguarded) and a NULL.
        const column = (name: string, ordinal: number, nativeType: string, logicalType: LogicalType, nullable = true): ColumnMetadata =>
          ({ name, ordinal, nativeType, logicalType, nullable, editable: false, generated: false, identity: false })
        const columns = [column('id', 0, 'INTEGER', 'integer', false), column('id', 1, 'INTEGER', 'integer', false), column('doc', 2, 'JSONB', 'json'), column('note', 3, 'TEXT', 'text'), column('flag', 4, 'BOOLEAN', 'bool')]
        const row = (index: number): CellValue[] => [
          { kind: 'int64', value: String(index) }, { kind: 'int64', value: String(index * 10) },
          { kind: 'json', raw: `{"big":12345678901234567890,"i":${String(index)}}` },
          { kind: 'text', value: index % 2 === 0 ? '=SUM(A1:A9)' : '-5' }, { kind: 'null' },
        ]
        return { results: [{ kind: 'rows', columns, rows: [row(1), row(2)], hasMore: false, commandTag: 'SELECT 2', warnings: [] }] }
      }
      if (sql.includes('LONGCELL')) {
        const columns: ColumnMetadata[] = [{ name: 'body', ordinal: 0, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false }]
        return { results: [{ kind: 'rows', columns, rows: [[{ kind: 'text', value: 'x'.repeat(5_000) }]], hasMore: false, commandTag: 'SELECT', warnings: [] }] }
      }
      if (sql.includes('OPAQUE')) {
        // Export fixture: the opaque column has no literal form, so an INSERT export writes NULL for
        // every `doc` value and reports that column (file tail comment and task log warning).
        const columns: ColumnMetadata[] = [
          { name: 'id', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false },
          { name: 'doc', ordinal: 1, nativeType: 'MYSTERY', logicalType: 'unknown', nullable: true, editable: false, generated: false, identity: false },
        ]
        const rows: CellValue[][] = [[this.value(1), { kind: 'opaque', typeName: 'MYSTERY', display: '<x/>' }], [this.value(2), { kind: 'opaque', typeName: 'MYSTERY', display: '<y/>' }]]
        return { results: [{ kind: 'rows', columns, rows, hasMore: false, commandTag: 'SELECT 2', warnings: [] }] }
      }
      const total = sql.includes('MANY') ? (this.behavior.rows ?? 10) : (sql.includes('ONE') ? 1 : 0)
      const columns: ColumnMetadata[] = [{ name: 'n', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }]
      const rows = Array.from({ length: Math.min(total, request.maxRows) }, (_, index) => [this.value(index)])
      // `hasMore` is a data fact (rows remain on the server); only a continuable request leaves a cursor open.
      const hasMore = total > request.maxRows
      if (hasMore && request.continuable) this.#cursor = { total, columns, offset: rows.length }
      else this.#cursor = undefined
      return { results: [{ kind: 'rows', columns, rows, hasMore, commandTag: `SELECT ${String(rows.length)}`, warnings: [] }] }
    }
    if (upper.startsWith('INSERT') || upper.startsWith('UPDATE') || upper.startsWith('DELETE')) {
      const insertRows = upper.startsWith('INSERT') ? 1 + (sql.match(/\),\s*\(/g)?.length ?? 0) : 1
      const affectedRows = this.behavior.editAffectedRows ?? (this.behavior.editAffectsZero === true && !upper.startsWith('INSERT') ? 0 : insertRows)
      const kind = upper.startsWith('INSERT') ? 'INSERT' : upper.startsWith('UPDATE') ? 'UPDATE' : 'DELETE'
      return { results: [{ kind: 'status', commandTag: `${kind} 0 ${String(affectedRows)}`, affectedRows, warnings: [] }] }
    }
    return { results: [{ kind: 'status', commandTag: upper.split(/\s+/)[0] ?? 'OK', affectedRows: 0, warnings: [] }] }
  }
  async cancel(_reason: string): Promise<void> {
    this.cancelCalls += 1
    if (this.behavior.ignoreCancel === true) return
    for (const reject of this.#cancelRejectors.splice(0)) reject()
  }
  async close(): Promise<void> {
    if (this.behavior.closeHangs === true) return await new Promise<void>(() => undefined)
    this.closed = true
    if (this.behavior.ignoreCancel !== true) for (const reject of this.#cancelRejectors.splice(0)) reject(Object.assign(new Error('closed'), { code: 'DC_CANCELLED' }))
  }
}

const PK_ITEMS: IndexInfo = { name: 'pk_items', kind: 'primary', columns: [{ name: 'id', position: 0 }] }

function fakeDescription(ref: ObjectRef): ObjectDescription {
  return {
    ref: { namespace: [...ref.namespace], name: ref.name, kind: 'table' }, kind: 'table',
    columns: [
      { name: 'id', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: true },
      { name: 'name', ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
    ],
    indexes: [PK_ITEMS], foreignKeys: [], checkConstraints: [], triggers: [],
    rowIdentity: { columns: ['id'], kind: 'primary-key' },
  }
}

/** The fake edits exactly like a real driver: through the SDK's one parameterised builder. */
function buildFakeEdit(build: EditBuildRequest, dialect: DialectRuntime): EditPlan {
  return buildSimpleEdit(build, dialect)
}
