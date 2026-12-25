import { createHash } from 'node:crypto'
import type { BuiltStatement, CellValue, ColumnMetadata, EditOperation, EditPlan, ObjectDescription, ObjectRef, RowIdentity, UniqueKeyCandidate } from '@dsh-data-center/driver-sdk/wire'
import type {
  OwnerRef, TableEditApplyRequest, TableEditApplyResult, TableEditBatchRequest, TableEditPreview, TableEditRequest,
} from '../../shared/types.ts'
import { DomainError, errorMessage, failureError } from '../errors.ts'
import { assertOwner, LOCAL_ACTOR } from '../ownership.ts'
import type { RuntimeConfig } from '../config.ts'
import type { SessionRuntimePort } from '../runtime/session-runtime-port.ts'
import type { QueryRuntimePort } from '../runtime/query-runtime-port.ts'
import type { TransactionRuntimePort } from '../runtime/transaction-runtime-port.ts'
import type { WorkspaceRepository } from '../storage/repositories.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import type { RuntimeEnvironment } from '../runtime/environment.ts'
import { withRuntimeDeadline } from './runtime-time.ts'

const MAX_PREVIEWS = 1_000
/**
 * Conservative placeholder budget for a multi-row INSERT until the driver contract exposes a
 * per-product limit. 30,000 stays below SQLite's default 32,766 variables and the 65,535 limit of
 * MySQL/PostgreSQL; one row is always attempted on its own when a table is wider than the budget.
 */
export const MAX_BATCH_PARAMS = 30_000

interface StoredPreview {
  readonly previewId: string
  readonly expiresAt: number
  readonly digest: string
  readonly owner: OwnerRef
  readonly connectionId: string
  readonly connectionRevision: number
  readonly namespace: readonly string[]
  readonly generationId: string
  readonly table: ObjectRef
  readonly operations: readonly EditOperation[]
  readonly confirmedKey?: readonly string[]
  readonly rowIdentity: RowIdentity
  readonly built: EditPlan
  readonly statementKinds: readonly EditOperation['kind'][]
  state: 'prepared' | 'claimed'
}

export class EditService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #connections: SessionRuntimePort
  readonly #transactions: TransactionRuntimePort
  readonly #runtime: QueryRuntimePort
  readonly #workspace: WorkspaceRepository
  readonly #config: () => RuntimeConfig
  readonly #environment: RuntimeEnvironment
  readonly #logger: { warn?(message: string): void }
  readonly #previews = new Map<string, StoredPreview>()

  constructor(deps: {
    resolver: ConnectionResolver; capabilities: CapabilityService; connections: SessionRuntimePort;
    transactions: TransactionRuntimePort; runtime: QueryRuntimePort; workspace: WorkspaceRepository;
    config: () => RuntimeConfig; environment: RuntimeEnvironment; logger?: { warn?(message: string): void }
  }) {
    this.#resolver = deps.resolver; this.#capabilities = deps.capabilities; this.#connections = deps.connections
    this.#transactions = deps.transactions; this.#runtime = deps.runtime; this.#workspace = deps.workspace; this.#config = deps.config
    this.#environment = deps.environment
    this.#logger = deps.logger ?? {}
  }

  async preview(request: TableEditRequest, requester: OwnerRef = LOCAL_ACTOR): Promise<TableEditPreview> {
    return this.#preview(request.target, request.object, [request.operation], request.confirmedKey, requester)
  }

  async previewBatch(request: TableEditBatchRequest, requester: OwnerRef = LOCAL_ACTOR): Promise<TableEditPreview> {
    if (request.operations.length === 0) throw new DomainError('database/bad-request', 'A batch edit needs at least one operation.')
    if (request.operations.length > 1_000) throw new DomainError('database/bad-request', 'A batch edit is limited to 1000 operations; split the change into smaller previews.')
    return this.#preview(request.target, request.object, request.operations, request.confirmedKey, requester)
  }

  async #preview(target: TableEditRequest['target'], object: ObjectRef, operations: readonly EditOperation[], confirmedKey: readonly string[] | undefined, requester: OwnerRef): Promise<TableEditPreview> {
    this.sweep()
    const definition = await this.#resolver.resolve(target)
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.edit.run)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.catalog.browse)
    if (definition.scope.access !== 'read-write') throw new DomainError('database/permission-denied', 'This connection is read-only; data editing is unavailable.')
    const statements: BuiltStatement[] = []
    const statementKinds: EditOperation['kind'][] = []
    const rowIdentity = (await this.#connections.withSession(
      definition, 'browse', { kind: 'user', id: 'data-edit' },
      async (session) => {
        const catalog = session.catalog
        const edit = session.edit
        if (catalog === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide catalog metadata.', { featureId: FEATURE_SLICES.catalog.browse, reason: 'unsupported' })
        if (edit === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide data editing.', { featureId: FEATURE_SLICES.edit.run, reason: 'unsupported' })
        const described = await withRuntimeDeadline(this.#environment, this.#config().query.statementTimeoutMs, (signal) => catalog.describe(object, signal))
        const columns = described.columns
        const rowIdentity = confirmedRowIdentity(described, confirmedKey)
        for (const operation of operations) validateOperation(operation, columns, rowIdentity)
        const appendPlan = (built: EditPlan, kind: EditOperation['kind']): void => {
          if (!Array.isArray(built.statements) || built.statements.length === 0) throw new DomainError('database/driver', 'The driver returned an empty edit plan.')
          statements.push(...built.statements)
          for (let index = 0; index < built.statements.length; index += 1) statementKinds.push(kind)
        }
        // Inserts that run together and write the same columns become multi-row statements through
        // the driver's `buildBatch` (paste / import), split to stay inside the conservative placeholder
        // budget. A driver without `buildBatch`, a lone insert, or a different column set builds one
        // statement per row; the operations keep their order.
        let cursor = 0
        while (cursor < operations.length) {
          const operation = operations[cursor]!
          if (operation.kind !== 'insert') {
            appendPlan(await edit.build({ table: object, operation, columns, rowIdentity }), operation.kind)
            cursor += 1
            continue
          }
          const shape = insertShape(operation)
          let end = cursor + 1
          while (end < operations.length) {
            const next = operations[end]!
            if (next.kind !== 'insert' || insertShape(next) !== shape) break
            end += 1
          }
          const run = operations.slice(cursor, end) as readonly Extract<EditOperation, { kind: 'insert' }>[]
          const batchSize = Math.max(1, Math.floor(MAX_BATCH_PARAMS / Math.max(1, Object.keys(run[0]!.values).length)))
          if (run.length > 1 && edit.buildBatch !== undefined) {
            for (let start = 0; start < run.length; start += batchSize) {
              const chunk = run.slice(start, start + batchSize)
              if (chunk.length > 1) {
                appendPlan(await edit.buildBatch(chunk.map((insert) => ({ table: object, operation: insert, columns, rowIdentity }))), 'insert')
              } else {
                appendPlan(await edit.build({ table: object, operation: chunk[0]!, columns, rowIdentity }), 'insert')
              }
            }
          } else {
            for (const insert of run) appendPlan(await edit.build({ table: object, operation: insert, columns, rowIdentity }), 'insert')
          }
          cursor = end
        }
        return { rowIdentity }
      },
    )).rowIdentity
    const scope = definition.scope
    const generationId = this.#connections.generationId(definition)
    const built: EditPlan = { statements }
    // The digest binds what will actually execute (sql + bound params), not only the human preview text.
    const digest = createHash('sha256').update(JSON.stringify({ scope, generationId, table: object, operations, rowIdentity, statements: statements.map((statement) => ({ sql: statement.sql, params: statement.params ?? null })) })).digest('hex')
    const previewId = `edit_${this.#environment.random.uuid()}`
    const expiresAt = this.#environment.clock.now() + Math.max(60_000, Math.min(this.#config().transactions.idleMs, 300_000))
    while (this.#previews.size >= MAX_PREVIEWS) {
      const oldest = this.#previews.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.#previews.delete(oldest)
    }
    this.#previews.set(previewId, {
      previewId, expiresAt, digest, owner: requester, connectionId: scope.connectionId,
      connectionRevision: scope.connectionRevision, namespace: [...scope.namespace],
      generationId, table: object, operations, ...(confirmedKey === undefined ? {} : { confirmedKey: [...confirmedKey] }),
      rowIdentity, built, statementKinds, state: 'prepared',
    })
    return {
      previewId, expiresAt, scope, generationId, digest,
      statements: statements.map((statement) => ({ sql: statement.sql, preview: statement.preview, summary: statement.summary })),
    }
  }

  async apply(request: TableEditApplyRequest, requester: OwnerRef = LOCAL_ACTOR): Promise<TableEditApplyResult> {
    this.sweep()
    const preview = this.#previews.get(request.previewId)
    if (preview === undefined) throw new DomainError('database/approval-required', 'The edit preview is missing, expired or already used; preview again.')
    assertOwner(preview.owner, requester, 'edit preview', request.previewId)
    if (preview.state !== 'prepared') throw new DomainError('database/approval-stale', 'This edit preview was already claimed or consumed.')
    if (preview.digest !== request.digest) throw new DomainError('database/approval-stale', 'The edit preview digest does not match.')
    // Claim synchronously, before the first await. Two simultaneous apply calls can never both
    // pass this gate. A failed execution deliberately stays claimed: the owner must preview again.
    preview.state = 'claimed'
    const current = await this.#resolver.resolve({
      connectionId: preview.connectionId, namespace: preview.namespace,
      expectedRevision: preview.connectionRevision,
    })
    if (this.#connections.generationId(current) !== preview.generationId) throw new DomainError('database/approval-stale', 'The target generation changed; preview the edit again.')
    const capabilities = await this.#capabilities.get(current)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.edit.run)
    // The key was valid at preview time. Schema changes can invalidate it without touching the
    // connection record, so re-describe immediately before the transaction and fence the preview if
    // the owner's chosen identity is no longer eligible.
    await this.#connections.withSession(
      current, 'browse', { kind: 'user', id: 'data-edit-verify' },
      async (session) => {
        const catalog = session.catalog
        if (catalog === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide catalog metadata.', { featureId: FEATURE_SLICES.catalog.browse, reason: 'unsupported' })
        const described = await withRuntimeDeadline(this.#environment, this.#config().query.statementTimeoutMs, (signal) => catalog.describe(preview.table, signal))
        const fresh = confirmedRowIdentity(described, preview.confirmedKey)
        if (fresh.kind !== preview.rowIdentity.kind || fresh.columns.length !== preview.rowIdentity.columns.length || !fresh.columns.every((name, index) => name === preview.rowIdentity.columns[index])) {
          throw new DomainError('database/approval-stale', 'The row identity changed after preview; preview the edit again.')
        }
      },
    )
    const owner: OwnerRef = { kind: 'tab', id: preview.previewId }
    const tx = await this.#transactions.begin(current, owner)
    let committed = false
    try {
      const preferences = this.#workspace.preferences().results
      const cfg = this.#config()
      const statements = preview.built.statements.map((statement: BuiltStatement, index) => ({
        sql: statement.sql, params: statement.params, category: preview.statementKinds[index] ?? preview.operations[0]?.kind ?? 'update', risk: 'write' as const,
      }))
      const started = await this.#runtime.startRun({
        definition: current, owner, statements, transactionId: tx.id, approvalDigest: preview.digest,
        options: {
          maxRows: preferences.maxRows, fetchSize: preferences.fetchSize, maxBytes: Math.min(4_096, preferences.maxMb) * 1024 * 1024,
          statementTimeoutMs: cfg.query.statementTimeoutMs, runTimeoutMs: cfg.query.runTimeoutMs, cancelGraceMs: cfg.query.cancelGraceMs, cancelOnDetach: false,
        },
      })
      const terminal = await this.#runtime.waitForTerminal(started.runId, owner)
      if (terminal.state !== 'completed') {
        const failure = terminal.terminal?.error
        // The driver classification (kind, vendor code, SQLSTATE, constraint / table / hint) travels
        // intact so the editor shows the same error card a failed query would.
        throw failure === undefined ? new DomainError('database/tx-lost', 'The edit failed and was rolled back.') : failureError(failure)
      }
      // A located row that no longer carries its key (or the values the editor saw) matches nothing:
      // servers report zero affected rows for it. That is a conflict, never a silent no-op.
      const unmatched = terminal.statements.findIndex((statement, index) =>
        (preview.statementKinds[index] === 'update' || preview.statementKinds[index] === 'delete') && statement.affectedRows === 0)
      if (unmatched >= 0) {
        throw new DomainError('database/edit-conflict', 'The row no longer matches what was previewed: it was changed or deleted in the meantime. Reload the data and apply the change again.', { statement: unmatched })
      }
      const settled = await this.#transactions.commit(tx.id, owner)
      if (settled.state !== 'disposed') throw new DomainError('database/tx-lost', settled.error?.message ?? 'The edit transaction could not be committed.')
      // A conforming driver answers COMMIT with ROLLBACK when the server rolled the transaction
      // back (for example a PostgreSQL aborted block). Disposed alone is not proof of a commit.
      if (settled.outcome !== 'COMMIT') {
        throw new DomainError('database/edit-conflict', 'The edit was rolled back by the server instead of being committed. Reload the data and apply the change again.', { outcome: settled.outcome ?? null })
      }
      committed = true
      const affectedRows = terminal.statements.reduce((sum, statement) => sum + (statement.affectedRows ?? 0), 0)
      return { applied: true, affectedRows, replayed: false }
    } catch (error) {
      // Any failure before the commit — a failed run, a busy supervisor, an unexpected throw — rolls
      // the transaction back now instead of leaving it to the idle sweeper.
      if (!committed && this.#transactions.get(tx.id, owner)?.state === 'active') {
        await this.#transactions.rollback(tx.id, owner).catch((rollbackError) => { this.#logger.warn?.(`db.edit.rollback-failed: ${errorMessage(rollbackError)}`) })
      }
      if (error instanceof DomainError) throw error
      throw new DomainError('database/tx-lost', `The edit could not be applied: ${errorMessage(error)}`)
    }
  }

  /** Remove previews for a connection / generation before they can be replayed. */
  invalidateConnection(connectionId: string): void {
    for (const [id, preview] of this.#previews) if (preview.connectionId === connectionId) this.#previews.delete(id)
  }
  invalidateAll(): void { this.#previews.clear() }
  sweep(): void {
    const now = this.#environment.clock.now()
    for (const [id, preview] of this.#previews) if (preview.expiresAt <= now) this.#previews.delete(id)
  }
}

/** Only a primary key or driver-reported rowid is implicitly trusted. Every non-primary unique key needs the owner's choice. */
export function confirmedRowIdentity(described: ObjectDescription, confirmedKey?: readonly string[]): RowIdentity {
  const current = described.rowIdentity
  if (current.kind === 'primary-key' || current.kind === 'rowid') return { kind: current.kind, columns: [...current.columns] }
  const candidates: readonly UniqueKeyCandidate[] = described.rowIdentityCandidates
    ?? (current.kind === 'unique-key' && current.columns.length > 0 ? [{ index: 'unique-key', columns: current.columns }] : [])
  if (confirmedKey === undefined) {
    if (candidates.length > 0 || current.kind === 'unique-key') {
      throw new DomainError('database/row-key-required', 'This table has no primary key. Confirm one of its unique keys before editing.', {
        candidates: candidates.map((candidate) => ({ index: candidate.index, columns: [...candidate.columns] })),
      })
    }
    throw new DomainError('database/row-key-invalid', 'This table has no stable row identity and is read-only.')
  }
  const chosen = candidates.find((candidate) => candidate.columns.length === confirmedKey.length && candidate.columns.every((name, index) => name === confirmedKey[index]))
  if (chosen === undefined) {
    throw new DomainError('database/row-key-invalid', 'The confirmed unique key is not an eligible row identity for this table. Choose one of the current candidates.', {
      candidates: candidates.map((candidate) => ({ index: candidate.index, columns: [...candidate.columns] })),
    })
  }
  return { kind: 'unique-key', columns: [...chosen.columns] }
}

/** The column set an insert writes, as a comparable key (table-column order does not matter to the SDK batch builder). */
function insertShape(operation: Extract<EditOperation, { kind: 'insert' }>): string {
  return Object.keys(operation.values).sort().join('\u0000')
}

function validateOperation(operation: EditOperation, columns: readonly ColumnMetadata[], rowIdentity: { readonly columns: readonly string[]; readonly kind: string }): void {
  const byName = new Map(columns.map((column) => [column.name, column]))
  const checkCell = (name: string, cell: CellValue, requireEditable: boolean): void => {
    const column = byName.get(name)
    if (column === undefined) throw new DomainError('database/bad-request', `Column "${name}" does not exist.`, { column: name })
    if (requireEditable && !column.editable) throw new DomainError('database/bad-request', `Column "${name}" is generated, identity-only or otherwise not editable.`, { column: name })
    if (cell.kind === 'opaque' || column.logicalType === 'unknown') throw new DomainError('database/bad-request', `Column "${name}" has an opaque type and is read-only.`, { column: name })
  }
  if (operation.kind === 'insert') {
    if (Object.keys(operation.values).length === 0) throw new DomainError('database/bad-request', 'An insert needs at least one value.')
    for (const [name, cell] of Object.entries(operation.values)) checkCell(name, cell, true)
    return
  }
  if (rowIdentity.columns.length === 0) throw new DomainError('database/unsupported', 'This table has no stable row identity; it is read-only.')
  const keyNames = Object.keys(operation.key)
  if (keyNames.length !== rowIdentity.columns.length || !rowIdentity.columns.every((name) => operation.key[name] !== undefined)) {
    throw new DomainError('database/bad-request', 'The edit key must exactly match the row identity columns.')
  }
  for (const [name, cell] of Object.entries(operation.key)) {
    if (cell.kind === 'null') throw new DomainError('database/bad-request', `Row identity column "${name}" cannot be null.`)
    checkCell(name, cell, false)
  }
  if (operation.kind === 'update') {
    if (Object.keys(operation.values).length === 0) throw new DomainError('database/bad-request', 'An update needs at least one changed value.')
    for (const [name, cell] of Object.entries(operation.values)) checkCell(name, cell, true)
  }
  // Expected values only take part in the comparison, so they must name existing columns; whether a
  // column can be compared at all is the dialect's decision (SDK builder).
  for (const name of Object.keys(operation.expected ?? {})) {
    if (!byName.has(name)) throw new DomainError('database/bad-request', `Column "${name}" does not exist.`, { column: name })
  }
}
