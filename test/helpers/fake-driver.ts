/**
 * A deterministic DriverPack used by Host/runtime tests. Its SQL surface is intentionally tiny:
 * SELECT yields generated rows, commands yield affectedRows, and special markers simulate slow,
 * hanging, failing and cancellable drivers.
 */
import { buildSimpleEdit, type EditDialectHooks } from '@dsh-data-center/driver-sdk/runtime'
import type {
  CatalogFacet, ConnectionDraft, ConnectRequest, ContinueRequest, DialectRuntime, DriverContribution, DriverError,
  DriverManifest, DriverSession, DriverSessionFacets, EditBuildRequest, EditPlan, ExecuteRequest, PlanOutcome, ProbeResult, ProductRuntime,
  RowsChunk, ServerSession, SessionAdminFacet, StatementOutcome, TransactionFacet, ValueCodec,
} from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, ObjectDescription, ObjectRef } from '@dsh-data-center/driver-sdk/wire'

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
}

const AUTHORING = {
  version: 1 as const, editorLanguageId: 'sql', identifierQuote: '"' as const, stringQuote: "'" as const,
  stringEscape: 'standard' as const, lineComments: ['--'], blockComments: [{ start: '/*', end: '*/' }],
  supportsDollarQuote: false,
  statementCategories: {
    SELECT: 'read' as const, VALUES: 'read' as const, SHOW: 'read' as const, WITH: 'read' as const, EXPLAIN: 'explain' as const,
    INSERT: 'insert' as const, UPDATE: 'update' as const, DELETE: 'delete' as const, CREATE: 'create' as const,
    ALTER: 'alter' as const, DROP: 'drop' as const, BEGIN: 'transaction' as const, COMMIT: 'transaction' as const, ROLLBACK: 'transaction' as const,
  },
  keywords: ['SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE', 'BEGIN', 'COMMIT', 'ROLLBACK'],
  literals: { booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text' } as const,
}

export interface FakeDriverState {
  readonly runtime: FakeRuntime
  contribution: DriverContribution
}

export function createFakeDriver(productId = 'fake', behavior: FakeBehavior = {}): FakeDriverState {
  const runtime = new FakeRuntime(productId, behavior)
  const manifest: DriverManifest = {
    apiVersion: 2, id: 'fake' as never, version: '1.0.0', label: { zh: '测试驱动', en: 'Fake driver' },
    products: [{
      id: productId as never, label: { zh: '测试产品', en: 'Fake product' }, namespaces: [{ key: 'database', label: '数据库' }],
      fields: [
        { key: 'host', label: 'Host', kind: 'text', role: 'host', default: 'localhost', required: true },
        { key: 'port', label: 'Port', kind: 'integer', default: 1234, min: 1, max: 65535 },
      ],
      secretSlots: [{ key: 'password', label: 'Password', required: false }], authoring: AUTHORING,
      features: {
        'query.execute': { available: true }, 'query.cancel': { available: true, limits: { mode: 'protocol' } },
        'result.continue': { available: true, limits: { mode: 'cursor' } }, 'transaction.managed': { available: true },
        'catalog.browse': { available: true }, 'catalog.ddl': { available: true }, 'catalog.search': { available: true },
        'planner.estimated': { available: true }, 'planner.analyze': { available: true }, 'data.edit': { available: true },
        'session.list': { available: true }, 'session.kill': { available: true },
      },
    }],
  }
  const contribution: DriverContribution = { manifest, load: async () => runtime }
  return { runtime, contribution }
}

export class FakeRuntime implements ProductRuntime {
  readonly #productId: string
  readonly #behavior: FakeBehavior
  readonly opened: FakeSession[] = []
  readonly killedSessionIds: (string | number)[] = []
  readonly dialect: DialectRuntime = {
    quoteIdentifier: (name) => `"${name.replaceAll('"', '""')}"`,
    qualify: (ref: ObjectRef) => [...ref.namespace, ref.name].map((part) => `"${part.replaceAll('"', '""')}"`).join('.'),
    placeholder: (index) => `$${index + 1}`,
    paginateRead: (sql, limit, offset) => `SELECT * FROM (${sql}) AS "dc_page" LIMIT ${limit + 1} OFFSET ${offset}`,
    literal: (value: CellValue) => value.kind === 'null' ? 'NULL' : value.kind === 'text' ? `'${value.value.replaceAll("'", "''")}'` : value.kind === 'number' || value.kind === 'int64' || value.kind === 'decimal' ? (value as { value: string | number }).value.toString() : `'${value.kind}'`,
  }
  readonly valueCodec: ValueCodec = {
    decode(raw, column) {
      if (raw === null || raw === undefined) return { kind: 'null' }
      if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
      if (typeof raw === 'bigint') return { kind: 'int64', value: raw.toString() }
      if (typeof raw === 'number') return column.logicalType === 'integer' ? { kind: 'int64', value: String(raw) } : { kind: 'number', value: raw }
      if (typeof raw === 'string') {
        if (column.logicalType === 'integer') return { kind: 'int64', value: raw }
        if (column.logicalType === 'decimal') return { kind: 'decimal', value: raw }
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
        case 'json': return JSON.stringify(value.value)
        case 'array': return value.value
        case 'opaque': throw new Error('opaque values are read-only')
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
    const candidate = error as { code?: string; message?: string; name?: string } | undefined
    const message = candidate?.message ?? String(error)
    if (candidate?.name === 'AbortError' || candidate?.code === 'DC_CANCELLED') return { kind: 'cancelled', message, retryable: false }
    if (candidate?.code === '23505') return { kind: 'constraint', message, driverCode: candidate.code, retryable: false }
    if (candidate?.code === '233' || candidate?.code === '08006') return { kind: 'disconnect', message, driverCode: candidate.code, retryable: false }
    if (candidate?.code === '42601') return { kind: 'syntax', message, driverCode: candidate.code, retryable: false }
    if (candidate?.code === '42P01') return { kind: 'not-found', message, driverCode: candidate.code, retryable: false }
    return { kind: 'unknown', message, retryable: false }
  }
}

export class FakeSession implements DriverSession {
  readonly request: ConnectRequest
  readonly productId: string
  readonly behavior: FakeBehavior
  readonly executed: ExecuteRequest[] = []
  closed = false
  cancelCalls = 0
  executeCalls = 0
  commitCalls = 0
  rollbackCalls = 0
  inTransaction = false
  #cursor: { readonly total: number; columns: readonly ColumnMetadata[]; offset: number } | undefined
  #cancelRejectors: ((error?: unknown) => void)[] = []
  readonly continuation
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner
  readonly edit
  readonly sessions: SessionAdminFacet
  readonly facets: DriverSessionFacets
  readonly killed: (string | number)[]

  constructor(request: ConnectRequest, productId: string, behavior: FakeBehavior, killed: (string | number)[] = []) {
    this.request = request; this.productId = productId; this.behavior = behavior
    this.killed = killed
    this.transaction = {
      begin: async () => { this.inTransaction = true },
      commit: async () => {
        this.commitCalls += 1
        if (this.behavior.commitHangs === true) return await new Promise<void>(() => undefined)
        this.inTransaction = false
      },
      rollback: async () => {
        this.rollbackCalls += 1
        if (this.behavior.rollbackHangs === true) return await new Promise<void>(() => undefined)
        this.inTransaction = false
      },
      inTransaction: async () => this.inTransaction,
    }
    this.catalog = {
      namespaces: async () => (this.behavior.invalidCatalog === true ? [{} as never] : [{ name: 'main', isDefault: true }]),
      objects: async (namespace) => [{ name: 'items', kind: 'table', schema: namespace[0] ?? 'main' }],
      describe: async (ref) => ({ ...fakeDescription(ref), ...(this.behavior.describe ?? {}) }),
      ddl: async (ref) => `CREATE TABLE ${ref.namespace.join('.')}.${ref.name} (id INTEGER PRIMARY KEY, name TEXT)`,
      search: async (text) => text.toLowerCase().includes('item') ? [{ name: 'items', kind: 'table' }] : [],
    }
    this.continuation = {
      fetch: async (req: ContinueRequest): Promise<RowsChunk> => {
        const cursor = this.#cursor
        if (cursor === undefined) throw Object.assign(new Error('The cursor is closed.'), { code: 'DC_CURSOR_CLOSED' })
        if (this.behavior.invalidChunk === true) return { rows: null, hasMore: true } as unknown as RowsChunk
        if (this.behavior.ignoreCancel === true && this.behavior.slowMs !== undefined) await new Promise<void>((resolve) => setTimeout(resolve, this.behavior.slowMs))
        const end = Math.min(cursor.total, cursor.offset + req.maxRows)
        const rows = Array.from({ length: end - cursor.offset }, (_, index) => [this.value(cursor.offset + index)])
        cursor.offset = end
        if (end >= cursor.total) this.#cursor = undefined
        return { rows, hasMore: end < cursor.total }
      },
      close: async () => {
        if (this.behavior.cursorCloseHangs === true) return await new Promise<void>(() => undefined)
        this.#cursor = undefined
      },
    }
    this.planner = {
      explain: async (sql: string, opts: { analyze: boolean }): Promise<PlanOutcome> => {
        if (this.behavior.invalidPlan === true) return { format: 'graph', text: 1 } as unknown as PlanOutcome
        return this.behavior.plan ?? ({ format: 'text', text: `plan(${opts.analyze ? 'analyze' : 'estimate'}): ${sql}`, summary: { text: 'fake plan', estimatedRows: 1 } })
      },
    }
    this.edit = {
      build: async (build: EditBuildRequest): Promise<EditPlan> => buildFakeEdit(build, this.dialectOf()),
    }
    this.sessions = {
      list: async () => [...(behavior.serverSessions ?? [
        { id: 1, user: 'tester', host: 'localhost', namespace: 'main', command: 'Sleep', elapsedSeconds: 3, state: 'sleeping', self: true },
        { id: 42, user: 'other', host: 'db.local', namespace: 'app', command: 'Query', elapsedSeconds: 12, state: 'running', statement: 'SELECT * FROM items', self: false },
      ])],
      kill: async (id) => { if (behavior.killSessionError !== undefined) throw behavior.killSessionError; this.killed.push(id) },
    }
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
  }
  dialectOf() { return (this as unknown as { _dialect?: DialectRuntime })._dialect }
  value(index: number): CellValue { return { kind: 'int64', value: String(index) } }
  async probe(_signal: AbortSignal): Promise<ProbeResult> {
    if (this.behavior.invalidProbe === true) return {} as unknown as ProbeResult
    if (this.behavior.probeFail === true) throw new Error('probe failed')
    if (this.behavior.probeHangs === true) return await new Promise<ProbeResult>(() => undefined)
    const features = {
      'query.execute': { state: 'supported' as const }, 'query.cancel': { state: 'supported' as const, limits: { mode: 'protocol' } },
      'result.continue': { state: 'supported' as const, limits: { mode: 'cursor' } }, 'transaction.managed': { state: 'supported' as const },
      'catalog.browse': { state: 'supported' as const }, 'catalog.ddl': { state: 'supported' as const }, 'catalog.search': { state: 'supported' as const },
      'planner.estimated': { state: 'supported' as const }, 'planner.analyze': { state: 'supported' as const }, 'data.edit': { state: 'supported' as const },
      'session.list': { state: 'supported' as const }, 'session.kill': { state: 'supported' as const },
    }
    return { serverVersion: '1.0.0', features, facts: { readOnlyEnforcement: 'policy-only', stringEscapes: 'standard' } }
  }
  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.executed.push(request)
    this.executeCalls += 1
    if (this.closed) throw new Error('The session is closed.')
    if (this.behavior.failOnExecuteCall === this.executeCalls) throw Object.assign(new Error('fake execute failed'), { code: this.behavior.failWithCode ?? '42601' })
    if (this.behavior.failWith !== undefined) throw this.behavior.failWith
    if (this.behavior.invalidOutcome === true) return { columns: [], rows: 'not-an-array', hasMore: false, continuation: false } as unknown as StatementOutcome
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
    if (upper.startsWith('SELECT')) {
      if (sql.includes('LONGCELL')) {
        const columns: ColumnMetadata[] = [{ name: 'body', ordinal: 0, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false }]
        return { columns, rows: [[{ kind: 'text', value: 'x'.repeat(5_000) }]], hasMore: false, continuation: false }
      }
      const total = sql.includes('MANY') ? (this.behavior.rows ?? 10) : (sql.includes('ONE') ? 1 : 0)
      const columns: ColumnMetadata[] = [{ name: 'n', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }]
      const rows = Array.from({ length: Math.min(total, request.maxRows) }, (_, index) => [this.value(index)])
      const hasMore = total > request.maxRows
      if (hasMore && request.continuable) this.#cursor = { total, columns, offset: rows.length }
      else this.#cursor = undefined
      return { columns, rows, hasMore, continuation: hasMore && request.continuable }
    }
    if (upper.startsWith('INSERT') || upper.startsWith('UPDATE') || upper.startsWith('DELETE')) {
      const affectedRows = this.behavior.editAffectsZero === true && !upper.startsWith('INSERT') ? 0 : 1
      return { columns: [], rows: [], affectedRows, hasMore: false, continuation: false }
    }
    return { columns: [], rows: [], hasMore: false, continuation: false }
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

function fakeDescription(ref: ObjectRef): ObjectDescription {
  return {
    ref: { namespace: [...ref.namespace], name: ref.name, kind: 'table' }, kind: 'table',
    columns: [
      { name: 'id', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: true },
      { name: 'name', ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
    ],
    indexes: [{ name: 'pk_items', kind: 'primary', columns: ['id'] }], foreignKeys: [],
    rowIdentity: { columns: ['id'], kind: 'primary-key' },
  }
}

/** The fake edits exactly like a real driver: through the SDK's one parameterised builder. */
function buildFakeEdit(build: EditBuildRequest, dialect: DialectRuntime | undefined): EditPlan {
  const hooks: EditDialectHooks = dialect ?? {
    quoteIdentifier: (name) => `"${name}"`,
    qualify: (ref) => [...ref.namespace, ref.name].map((part) => `"${part}"`).join('.'),
    placeholder: (index) => `$${index}`,
    literal: (value) => value.kind === 'text' ? `'${value.value.replaceAll("'", "''")}'` : value.kind === 'int64' ? value.value : 'NULL',
  }
  return buildSimpleEdit(build, hooks)
}
