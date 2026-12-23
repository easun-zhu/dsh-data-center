/**
 * Driver runtime interfaces and manifest validation (Host-only subpath).
 * Must not be imported by the browser half.
 *
 * It is also the one subpath the DriverPacks import for host-side helpers: the error carrier (`DriverFault`,
 * `isDriverError`), promise plumbing (`raceAbort`, `closeWithGrace`), SQL text helpers, plan normalisation,
 * feature-state derivation, row identity and the shared edit builder are re-exported here. The architecture
 * gate whitelists exactly the `wire`, `cells`, `runtime` and `contract` subpaths for DriverPacks, so new
 * host-side helpers go into a module under `src/` and are re-exported from this file rather than getting a
 * new subpath (which would also need a build entry).
 */
import type {
  BuiltStatement, CellValue, ColumnMetadata, ConnectionIssue, ContinueRequest,
  DriverContribution, DriverError, DriverId, DriverManifest, EditBuildRequest, EditPlan, EffectiveCapabilities, ExecuteRequest,
  IndexInfo, JsonObject, JsonValue, NamespaceInfo, ObjectDescription, ObjectInfo, ObjectRef, PlanOutcome, ProbeResult, ProductId,
  ProductManifest, RoutineInfo, RoutineSource, RowIdentity, RowsChunk, ServerSession, StatementOutcome, DriverRegistrar,
} from './wire.ts'
import { driverManifestSchema } from './wire.ts'
export type {
  CellValue, ColumnMetadata, ConnectionIssue, ContinueRequest, DriverContribution, DriverError, DriverManifest, DriverRegistrar,
  EditBuildRequest, EditPlan, EffectiveCapabilities, ExecuteRequest, JsonObject, JsonValue, ObjectDescription, ObjectInfo, ObjectRef,
  ObjectKind, PlanOutcome, ProbeResult, ProductManifest, RoutineInfo, RoutineSource, RowIdentity, RowsChunk, ServerSession,
  StatementOutcome, BuiltStatement,
} from './wire.ts'
export type { DriverErrorKind } from './wire.ts'
export {
  DriverFault, isDriverError, isDriverErrorKind, defaultRetryable, unsupportedFeature, cancelledFault, timeoutFault, asDriverError,
} from './errors.ts'
export type { DriverFaultOptions } from './errors.ts'
export { settleWithin, raceAbort, closeWithGrace } from './async.ts'
export type { RaceAbortOptions, Settled } from './async.ts'
export {
  quoteIdentifier, skipLeadingTrivia, leadingKeyword, leadingStatement, sameStatement, transactionEffect,
} from './sql.ts'
export type { SqlTriviaSyntax, LeadingTokenOptions, TransactionRules, TransactionEffect } from './sql.ts'
export { numberish, planNormalizer } from './plan.ts'
export type { PlanAccumulator } from './plan.ts'
export { declaredFeatureState, deriveFeatureStates } from './features.ts'
export type { DeriveFeatureStatesOptions } from './features.ts'
export { deriveRowIdentity, uniqueKeyCandidates, isCompleteNotNullIndex, groupRows } from './identity.ts'
export type { RowIdentityOptions, DerivedRowIdentity } from './identity.ts'
export { buildSimpleEdit } from './edit.ts'
export type { EditDialectHooks, EditSummaries, EditTarget } from './edit.ts'
export { parseVersion, compareVersions } from './versions.ts'
export { cellToPlainJson, bytesFromBase64Cell } from './cells.ts'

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

/** Quoting, placeholders, pagination and safe literal rendering. No security/policy decisions. */
export interface DialectRuntime {
  quoteIdentifier(name: string): string
  qualify(ref: ObjectRef): string
  placeholder(index: number): string
  /**
   * Wraps a read statement so the server produces no more than limit+1 rows from offset. Only
   * products that continue by re-querying (offset mode) provide it; cursor products do not.
   */
  paginateRead?(sql: string, limit: number, offset: number): string
  /** Safely renders one value as a literal, used only for previews (execution binds parameters). */
  literal(value: CellValue, column?: ColumnMetadata): string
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
  /** Idempotent; closing an exhausted cursor is fine. */
  close(): Promise<void>
}

export interface TransactionFacet {
  begin(signal: AbortSignal): Promise<void>
  commit(signal: AbortSignal): Promise<void>
  rollback(signal: AbortSignal): Promise<void>
  inTransaction(): Promise<boolean>
}

export interface CatalogFacet {
  namespaces(signal: AbortSignal): Promise<NamespaceInfo[]>
  objects(namespace: readonly string[], signal: AbortSignal): Promise<ObjectInfo[]>
  describe(ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription>
  ddl?(ref: ObjectRef, signal: AbortSignal): Promise<string>
  routines?(namespace: readonly string[], signal: AbortSignal): Promise<RoutineInfo[]>
  routineSource?(ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource>
  search?(text: string, namespace: readonly string[] | undefined, limit: number, signal: AbortSignal): Promise<ObjectInfo[]>
}

export interface PlannerFacet {
  explain(sql: string, options: { readonly analyze: boolean; readonly signal: AbortSignal }): Promise<PlanOutcome>
}

export interface SessionAdminFacet {
  list(signal: AbortSignal): Promise<ServerSession[]>
  kill(id: string | number, signal: AbortSignal): Promise<void>
}

/** Builds parameterised edit DML. It is the only place product-specific edit SQL exists. */
export interface EditFacet {
  build(request: EditBuildRequest): Promise<EditPlan>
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
}

export interface ProductRuntime {
  validateConnection(input: ConnectionDraft): Promise<ConnectionIssue[]>
  connect(request: ConnectRequest): Promise<DriverSession>
  readonly dialect: DialectRuntime
  readonly valueCodec: ValueCodec
  classifyError(error: unknown): DriverError
}

export interface ManifestIssue { readonly path: string; readonly message: string }

/**
 * Validates the serialisable manifest and checks that every declared feature is known to the
 * installed core feature registry. Returns all problems; callers register nothing when non-empty.
 */
export function validateManifest(manifest: DriverManifest, knownFeatureIds: ReadonlySet<string>): ManifestIssue[] {
  const issues: ManifestIssue[] = []
  const parsed = driverManifestSchema.safeParse(manifest)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) issues.push({ path: issue.path.join('.') || '<root>', message: issue.message })
    return issues
  }
  if (manifest.apiVersion !== 2) issues.push({ path: 'apiVersion', message: `Unsupported driver API version ${String(manifest.apiVersion)}; this SDK implements apiVersion 2.` })
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.id)) issues.push({ path: 'id', message: 'Driver id must be a lower-case hyphenated identifier.' })
  if (manifest.products.length === 0) issues.push({ path: 'products', message: 'A DriverPack must declare at least one product.' })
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
    for (const key of Object.keys(product.features)) {
      if (!knownFeatureIds.has(key)) issues.push({ path: `${prefix}.features.${key}`, message: `Feature "${key}" is not registered by the installed core.` })
    }
    const categoryKeys = Object.keys(product.authoring.statementCategories)
    if (categoryKeys.length === 0) issues.push({ path: `${prefix}.authoring.statementCategories`, message: 'At least one statement category is required.' })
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
