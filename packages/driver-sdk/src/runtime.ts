/**
 * Driver runtime interfaces and manifest validation (Host-only subpath).
 * Must not be imported by the browser half.
 *
 * It is also the one subpath the DriverPacks import for host-side helpers: the error carrier (`DriverFault`,
 * `isDriverError`), promise plumbing (`raceAbort`, `closeWithGrace`), SQL text helpers, plan normalisation,
 * feature-state derivation, row identity, the shared edit builder and the JSON-lines sidecar client are
 * re-exported here. The architecture gate whitelists exactly the `wire`, `cells`, `runtime` and `contract`
 * subpaths for DriverPacks, so new host-side helpers go into a module under `src/` and are re-exported from
 * this file rather than getting a new subpath (which would also need a build entry).
 */
import type {
  CellValue, ColumnMetadata, ConnectionIssue, ContinueRequest,
  DriverError, DriverId, DriverManifest, EditBuildRequest, EditPlan, EffectiveCapabilities, ExecuteRequest,
  JsonObject, JsonValue, NamespaceInfo, ObjectDescription, ObjectInfo, ObjectKind, ObjectRef, PlanOutcome, ProbeResult, ProductId,
  ProductManifest, RoutineInfo, RoutineKind, RoutineSource, ResultSet, RowsChunk, ServerSession, SessionKillOptions, StatementOutcome,
  SqlAuthoringProfile, TransactionBeginOptions, TransactionStatus,
} from './wire.ts'
import { driverManifestSchema, FEATURE_LIMITS_SCHEMAS, REQUIRED_FEATURE_IDS, scan } from './wire.ts'
export type {
  CellValue, ColumnMetadata, ConnectionIssue, ContinueRequest, DriverContribution, DriverError, DriverErrorDetails, DriverManifest, DriverRegistrar,
  EditBuildRequest, EditPlan, EffectiveCapabilities, ExecuteRequest, JsonObject, JsonValue, ObjectDescription, ObjectInfo, ObjectRef,
  ObjectKind, PlanOutcome, ProbeResult, ProductManifest, RoutineInfo, RoutineKind, RoutineSource, RowIdentity, RowsChunk, ServerSession,
  SessionKillMode, SessionKillOptions, SessionKillLimits, StatementOutcome, BuiltStatement, Diagnostic, DiagnosticLevel, IsolationLevel,
  SqlAuthoringProfile, TransactionBeginOptions, TransactionLimits, TransactionStatus, ResultSet, ParamMode, CheckConstraintInfo, PartitionInfo, TriggerSummary,
  IndexColumn, IndexKind, OpaqueReason, FloatSpecial, TimestampLiteral, BlockCommentSyntax,
} from './wire.ts'
export { columnsOf } from './wire.ts'
export type { DriverErrorKind } from './wire.ts'
export {
  DriverFault, isDriverError, isDriverErrorKind, retryableByKind, unsupportedFeature, cancelledFault, timeoutFault, asDriverError,
  classifyBySqlState, hasServerCode,
} from './errors.ts'
export type { DriverFaultOptions } from './errors.ts'
export { settleWithin, raceAbort, closeWithGrace } from './async.ts'
export type { RaceAbortOptions, Settled } from './async.ts'
export {
  quoteIdentifier, skipLeadingTrivia, skipCommentAt, leadingKeyword, leadingStatement, sameStatement, transactionEffect, implicitCommitFromProfile,
  lineCommentRequiresWhitespace, lineCommentBoundaryAt,
} from './sql.ts'
export type { SqlTriviaSyntax, LeadingTokenOptions, TransactionRules, TransactionEffect } from './sql.ts'
export { withSqlLexicalOverrides, expandExecutableComments, SqlBoundaryError, splitSqlBoundaries, tokenizeSql } from './sql-boundaries.ts'
export type { SqlLexicalOverrides, SqlStatementRange, SqlToken } from './sql-boundaries.ts'
export { numberish, planNormalizer } from './plan.ts'
export type { PlanAccumulator } from './plan.ts'
export { declaredFeatureState, deriveFeatureStates } from './features.ts'
export type { DeriveFeatureStatesOptions } from './features.ts'
export { deriveRowIdentity, uniqueKeyCandidates, isCompleteNotNullIndex, groupRows } from './identity.ts'
export type { RowIdentityOptions, DerivedRowIdentity } from './identity.ts'
export { buildSimpleEdit, buildBatchInsert } from './edit.ts'
export type { EditDialectHooks, EditSummaries, EditTarget } from './edit.ts'
export { parseVersion, compareVersions } from './versions.ts'
export { cellToPlainJson, bytesFromBase64Cell, numberCell, isTruncatedCell, temporalInstant, parseJsonCell, literalOrUndefined, hasUnrenderableLiteralValue } from './cells.ts'
export type { LiteralRenderer } from './cells.ts'
export { SidecarClient, SidecarReplyError, serveSidecar } from './sidecar.ts'
export type { SidecarOptions, SidecarSpawn, SidecarRequestOptions } from './sidecar.ts'

export interface ConnectionDraft {
  readonly driverId: string
  readonly productId: string
  readonly options: JsonObject
  readonly secrets?: Readonly<Record<string, string>>
  readonly readOnly: boolean
}

export interface ConnectRequest {
  readonly connectionId: string
  readonly revision: number
  readonly driverId: DriverId
  readonly productId: ProductId
  readonly options: JsonObject
  /** Resolved by core and never persisted, logged or returned. */
  readonly secrets: Readonly<Record<string, string>>
  readonly namespace: readonly string[]
  readonly access: 'read-write' | 'read-only'
  readonly timeouts: { readonly connectMs: number; readonly statementMs: number }
  readonly signal: AbortSignal
}

/**
 * Quoting, placeholders, pagination and safe literal rendering of one session. No security/policy
 * decisions. It lives on the session because literal escaping may depend on session state
 * (`sql_mode`, `search_path`, NLS formats).
 */
export interface DialectRuntime {
  quoteIdentifier(name: string): string
  qualify(ref: ObjectRef): string
  placeholder(index: number): string
  /**
   * Wraps a read statement so the server produces no more than limit+1 rows from offset. Only
   * products that continue by re-querying (offset mode) provide it; cursor products do not.
   */
  paginateRead?(sql: string, limit: number, offset: number): string
  /**
   * Safely renders one value as a literal, used only for previews and INSERT export (execution binds
   * parameters). Returns `undefined` when the value has no literal form in this dialect (opaque
   * types, truncated LOBs, specials the product cannot spell); callers skip the column or write NULL and say so.
   */
  literal(value: CellValue, column?: ColumnMetadata): string | undefined
}

export interface ValueCodec {
  /** Driver-native value → canonical CellValue. Must never guess types from text prefixes. */
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue
  /** Canonical value → a value suitable for the driver's parameter binding. */
  encode(value: CellValue, column?: ColumnMetadata): unknown
}

export interface ContinuationFacet {
  /** Pull the next batch from the cursor and keep its session pinned until close or exhaustion. */
  fetch(request: ContinueRequest): Promise<RowsChunk>
  /**
   * Ends the current result set and advances to the next one of a multi-result statement (`CALL`,
   * anonymous block with several SELECTs); `undefined` when nothing is left. Only products declaring
   * `result.continue` limits `{ nextResultSet: true }` implement it.
   */
  next?(signal?: AbortSignal): Promise<ResultSet | undefined>
  /** Closes every cursor of the statement. Idempotent; closing an exhausted cursor is fine. */
  close(signal?: AbortSignal): Promise<void>
}

export interface TransactionFacet {
  begin(signal: AbortSignal, options?: TransactionBeginOptions): Promise<void>
  /**
   * Resolves with the tag the server reported: `ROLLBACK` when it refused to commit an aborted
   * transaction (PG `in_failed_sql_transaction`). A driver that cannot confirm the outcome must
   * throw `disconnect`.
   */
  commit(signal: AbortSignal): Promise<{ readonly commandTag: 'COMMIT' | 'ROLLBACK' }>
  rollback(signal: AbortSignal): Promise<void>
  /**
   * Server truth after every statement: `open` false means an implicit commit ended the transaction
   * (MySQL / Oracle DDL); `aborted` true means only ROLLBACK is accepted. Uses protocol state where the
   * protocol has it (PG ReadyForQuery, MySQL server status), otherwise the driver tracks it.
   */
  status(): Promise<TransactionStatus>
  savepoint?(name: string, signal: AbortSignal): Promise<void>
  rollbackTo?(name: string, signal: AbortSignal): Promise<void>
}

export interface CatalogObjectsOptions { readonly kinds?: readonly ObjectKind[] }
export interface CatalogRoutinesOptions { readonly kinds?: readonly RoutineKind[] }

export interface CatalogFacet {
  /** Namespace paths the product can switch to (one entry per level value; two-level products give both levels). */
  namespaces(signal: AbortSignal): Promise<NamespaceInfo[]>
  objects(namespace: readonly string[], options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]>
  describe(ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription>
  ddl?(ref: ObjectRef, signal: AbortSignal): Promise<string>
  routines?(namespace: readonly string[], options: CatalogRoutinesOptions, signal: AbortSignal): Promise<RoutineInfo[]>
  /** `ref.name` may carry a signature (`name(integer, text)`) to pick one overload; the returned `ref` is the one matched. */
  routineSource?(ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource>
  search?(text: string, namespace: readonly string[] | undefined, limit: number, options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]>
}

export interface ExplainOptions {
  /** Bind values for a parameterised statement; drivers that cannot EXPLAIN with binds raise `unsupported`. */
  readonly params?: readonly CellValue[]
  readonly analyze: boolean
  readonly verbose?: boolean
  readonly buffers?: boolean
  readonly costs?: boolean
  readonly timeoutMs?: number
  readonly signal: AbortSignal
}

export interface PlannerFacet {
  explain(sql: string, options: ExplainOptions): Promise<PlanOutcome>
}

export interface SessionAdminFacet {
  list(signal: AbortSignal): Promise<ServerSession[]>
  /** `cancel` stops the running statement of `id`; `terminate` ends the session. A mode the product lacks is `unsupported`. */
  kill(id: string | number, options: SessionKillOptions, signal: AbortSignal): Promise<void>
}

/** Builds parameterised edit DML. It is the only place product-specific edit SQL exists. */
export interface EditFacet {
  build(request: EditBuildRequest): Promise<EditPlan>
  /** Many inserts of one shape as a single multi-row statement; absent when the product lacks multi-row VALUES. */
  buildBatch?(requests: readonly EditBuildRequest[]): Promise<EditPlan>
}

/**
 * Explicit feature facet map of one session. A driver fills exactly the facets it implements;
 * an absent key means that facet is not offered. Core maps every feature id (including the
 * sub-features of a facet, such as `catalog.ddl`) to one entry here, so a feature can never be
 * reached through an ad-hoc property on the session object.
 */
export interface DriverSessionFacets {
  readonly continuation?: ContinuationFacet
  readonly transaction?: TransactionFacet
  readonly catalog?: CatalogFacet
  readonly planner?: PlannerFacet
  readonly sessions?: SessionAdminFacet
  readonly edit?: EditFacet
}

export interface DriverSession {
  probe(signal: AbortSignal): Promise<ProbeResult>
  execute(request: ExecuteRequest): Promise<StatementOutcome>
  /** Truly stops the executing statement; idempotent. Unconfirmed cancellation invalidates the session. */
  cancel(reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void>
  close(): Promise<void>
  /** The only surface feature facets are read from. */
  readonly facets: DriverSessionFacets
  /** Session-bound dialect: literal escaping may depend on session state (`sql_mode`, `search_path`). */
  readonly dialect: DialectRuntime
  /**
   * Effective lexical facts of this live session when they can differ from the static manifest
   * (for example MySQL `sql_mode`). Host safety gates must use this, not only `manifest.authoring`.
   */
  readonly authoring: SqlAuthoringProfile
  /** Liveness check without a statement round trip where the protocol allows; otherwise a trivial query. */
  ping?(signal: AbortSignal): Promise<void>
  /** Rolls back, closes cursors and clears temporary state; the session stays usable. */
  reset?(signal: AbortSignal): Promise<void>
  /** Switches the default namespace without reconnecting. */
  setNamespace?(namespace: readonly string[], signal: AbortSignal): Promise<void>
  /** Re-authenticates the live session with fresh secrets (token expiry). */
  reauth?(secrets: Readonly<Record<string, string>>, signal: AbortSignal): Promise<void>
  /**
   * True once the session was closed or invalidated by its driver/transport, even before the
   * next operation reports the failure. Drivers that expose this let Host retire idle warm
   * sessions proactively instead of keeping a stale "connected" state.
   */
  readonly closed?: boolean
}

export interface AuthenticationResult {
  /** Secrets to hand to `connect` (token, session cookie); core stores them like typed secrets. */
  readonly secrets: Readonly<Record<string, string>>
  readonly expiresAt?: number
}

export interface ProductRuntime {
  validateConnection(input: ConnectionDraft): Promise<ConnectionIssue[]>
  /** OAuth / IAM token exchange before `connect`; absent when the product needs none. */
  authenticate?(draft: ConnectionDraft, signal: AbortSignal): Promise<AuthenticationResult>
  connect(request: ConnectRequest): Promise<DriverSession>
  readonly valueCodec: ValueCodec
  classifyError(error: unknown): DriverError
}

export interface ManifestIssue { readonly path: string; readonly message: string }

export interface ValidateManifestOptions {
  /** Feature ids the installed core requires every product to declare available; defaults to `REQUIRED_FEATURE_IDS`. */
  readonly requiredFeatureIds?: Iterable<string>
}

/** A declared `limits` must match its feature's structure; an absent `limits` means "no limits" and is fine. */
function scanLimits(featureId: string, limits: unknown): string | undefined {
  if (limits === undefined) return undefined
  const schema = FEATURE_LIMITS_SCHEMAS[featureId]
  if (schema === undefined) return `Feature "${featureId}" has no limits schema and must not declare limits.`
  const scanned = scan(schema, limits)
  return scanned.ok ? undefined : scanned.error
}

/**
 * Validates the serialisable manifest and checks that every declared feature is known to the
 * installed core feature registry, that the required features are present, that every declared
 * `limits` has the structure its feature promises, and that namespace levels are well-formed.
 * Returns all problems; callers register nothing when non-empty.
 */
export function validateManifest(manifest: DriverManifest, knownFeatureIds: ReadonlySet<string>, options: ValidateManifestOptions = {}): ManifestIssue[] {
  const issues: ManifestIssue[] = []
  const parsed = driverManifestSchema.safeParse(manifest)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) issues.push({ path: issue.path.join('.') || '<root>', message: issue.message })
    return issues
  }
  if (manifest.apiVersion !== 3) issues.push({ path: 'apiVersion', message: `Unsupported driver API version ${String(manifest.apiVersion)}; this SDK implements apiVersion 3.` })
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.id)) issues.push({ path: 'id', message: 'Driver id must be a lower-case hyphenated identifier.' })
  if (manifest.products.length === 0) issues.push({ path: 'products', message: 'A DriverPack must declare at least one product.' })
  const required = new Set(options.requiredFeatureIds ?? REQUIRED_FEATURE_IDS)
  const productIds = new Set<string>()
  for (const [productIndex, product] of manifest.products.entries()) {
    const prefix = `products.${productIndex}`
    if (productIds.has(product.id)) issues.push({ path: `${prefix}.id`, message: `Duplicate product id "${product.id}".` })
    productIds.add(product.id)
    const fieldKeys = new Set<string>()
    for (const field of product.fields) {
      if (fieldKeys.has(field.key)) issues.push({ path: `${prefix}.fields`, message: `Duplicate field "${field.key}".` })
      fieldKeys.add(field.key)
      if (field.kind === 'enum' && (field.options === undefined || field.options.length === 0)) issues.push({ path: `${prefix}.fields.${field.key}`, message: 'Enum fields need options.' })
      if (field.visibleWhen !== undefined && !product.fields.some((candidate) => candidate.key === field.visibleWhen?.field)) issues.push({ path: `${prefix}.fields.${field.key}`, message: `Unknown visibleWhen field "${field.visibleWhen.field}".` })
    }
    const secretKeys = new Set<string>()
    for (const slot of product.secretSlots) {
      if (secretKeys.has(slot.key)) issues.push({ path: `${prefix}.secretSlots`, message: `Duplicate secret slot "${slot.key}".` })
      if (fieldKeys.has(slot.key)) issues.push({ path: `${prefix}.secretSlots.${slot.key}`, message: 'Secret slots cannot also be ordinary fields.' })
      secretKeys.add(slot.key)
    }
    const levelKeys = new Set<string>()
    for (const level of product.namespaces) {
      if (levelKeys.has(level.key)) issues.push({ path: `${prefix}.namespaces`, message: `Duplicate namespace level "${level.key}".` })
      levelKeys.add(level.key)
      if (secretKeys.has(level.key)) issues.push({ path: `${prefix}.namespaces.${level.key}`, message: 'A namespace level key cannot also be a secret slot.' })
      // A field that shares the level's key is where the level's default comes from; its role must say so.
      const matching = product.fields.find((candidate) => candidate.key === level.key)
      if (matching === undefined) issues.push({ path: `${prefix}.namespaces.${level.key}`, message: `Namespace level "${level.key}" has no corresponding field.` })
      else if (matching.role !== 'database' && matching.role !== 'service') issues.push({ path: `${prefix}.namespaces.${level.key}`, message: `Field "${level.key}" shares the namespace level key and must carry the database or service role.` })
    }
    const whitespaceMarkers = product.authoring.lineCommentWhitespaceMarkers
    if (whitespaceMarkers !== undefined) {
      const seen = new Set<string>()
      for (const marker of whitespaceMarkers) {
        if (!product.authoring.lineComments.includes(marker)) issues.push({ path: `${prefix}.authoring.lineCommentWhitespaceMarkers`, message: `Whitespace-sensitive marker ${JSON.stringify(marker)} is not declared in lineComments.` })
        if (seen.has(marker)) issues.push({ path: `${prefix}.authoring.lineCommentWhitespaceMarkers`, message: `Duplicate whitespace-sensitive marker ${JSON.stringify(marker)}.` })
        seen.add(marker)
      }
    }
    for (const id of required) {
      if (product.features[id] === undefined) issues.push({ path: `${prefix}.features.${id}`, message: `Feature "${id}" is required and must be declared.` })
      else if (!product.features[id]!.available) issues.push({ path: `${prefix}.features.${id}`, message: `Feature "${id}" is required and must be declared available.` })
    }
    for (const [key, declared] of Object.entries(product.features)) {
      if (!knownFeatureIds.has(key)) issues.push({ path: `${prefix}.features.${key}`, message: `Feature "${key}" is not registered by the installed core.` })
      const problem = scanLimits(key, declared.limits)
      if (problem !== undefined) issues.push({ path: `${prefix}.features.${key}.limits`, message: problem })
    }
    const categoryKeys = Object.keys(product.authoring.statementCategories)
    if (categoryKeys.length === 0) issues.push({ path: `${prefix}.authoring.statementCategories`, message: 'At least one statement category is required.' })
    for (const pattern of [...product.authoring.lockingReadPatterns, ...product.authoring.writingReadPatterns]) {
      try { new RegExp(pattern, 'i') } catch { issues.push({ path: `${prefix}.authoring`, message: `Invalid statement pattern ${JSON.stringify(pattern)}.` }) }
    }
  }
  return issues
}

/** Runtime feature registry: open ids, closed at registration time only. */
export interface FeatureDefinition {
  readonly id: string
  readonly description?: string
  /** Every product of an installed DriverPack must declare this feature available. */
  readonly required?: boolean
  /**
   * The session facet that implements the feature (`session.facets[facet]`); absent for the two
   * base session methods (`query.execute`, `query.cancel`). Contract checks and docs derive from it.
   */
  readonly facet?: keyof DriverSessionFacets
  readonly validateLimits?: (limits: JsonValue | undefined) => string | undefined
}

export class FeatureRegistry {
  readonly #definitions = new Map<string, FeatureDefinition>()
  register(definition: FeatureDefinition): () => void {
    if (this.#definitions.has(definition.id)) throw new Error(`Feature "${definition.id}" is already registered.`)
    this.#definitions.set(definition.id, Object.freeze({ ...definition }))
    return () => { this.#definitions.delete(definition.id) }
  }
  has(id: string): boolean { return this.#definitions.has(id) }
  get(id: string): FeatureDefinition | undefined { return this.#definitions.get(id) }
  ids(): ReadonlySet<string> { return new Set(this.#definitions.keys()) }
  list(): readonly FeatureDefinition[] { return Object.freeze([...this.#definitions.values()]) }
  /** Feature ids every product must declare available, in registration order. */
  requiredIds(): readonly string[] { return this.list().filter((definition) => definition.required === true).map((definition) => definition.id) }
  validateDeclaration(product: ProductManifest): string[] {
    const problems: string[] = []
    for (const [key, declared] of Object.entries(product.features)) {
      const definition = this.#definitions.get(key)
      if (definition === undefined) { problems.push(`Feature "${key}" is not registered.`); continue }
      if (declared.available) {
        const problem = definition.validateLimits?.(declared.limits)
        if (problem !== undefined) problems.push(`${key}: ${problem}`)
      }
    }
    return problems
  }
}

/** Filled by core when it computes EffectiveCapabilities. Used only to keep docs and tests honest. */
export type CapabilityFacts = EffectiveCapabilities['facts']
