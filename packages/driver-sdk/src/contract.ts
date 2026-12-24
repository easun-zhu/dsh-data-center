/**
 * Driver contract-test kit (design §12.1). These are deliberately pure: DriverPack tests and core tests
 * share the same checks without importing a concrete database library or the DSH runtime.
 *
 * `runContractSuite(contribution, harness)` walks every product manifest and checks the three-way
 * capability agreement the workbench relies on: what the manifest declares, what the probe reports and
 * what the session actually exposes. Every value the suite receives on the way is validated with the zod
 * schema exported next to its wire type.
 */
import type { z } from 'zod'
import type {
  CellValue, DriverError, DriverErrorKind, EditBuildRequest, FeatureState, JsonValue, ObjectRef, ParamMode, ProductManifest, ResultSet,
  SqlAuthoringProfile, StatementOutcome,
} from './wire.ts'
import {
  cellValueSchema, diagnosticsSchema, driverErrorSchema, editPlanSchema, namespaceInfoSchema, objectDescriptionSchema, objectInfoSchema,
  planOutcomeSchema, probeResultSchema, resultSetSchema, routineInfoSchema, routineSourceSchema, rowsChunkSchema, scan, serverSessionSchema,
  statementOutcomeSchema, transactionStatusSchema,
} from './wire.ts'
import type { DriverContribution, DriverSession, DriverSessionFacets, ProductRuntime } from './runtime.ts'
import { asDriverError, retryableByKind, isDriverError, validateManifest } from './runtime.ts'
import { SqlBoundaryError, splitSqlBoundaries } from './sql-boundaries.ts'
import { hasServerCode } from './errors.ts'

export { retryableByKind, isDriverError }

export function assertNever(value: never, message = 'Unexpected value'): never { throw new Error(`${message}: ${String(value)}`) }

export function describeError(error: DriverError): string {
  const feature = error.featureId === undefined ? '' : ` [${error.featureId}]`
  return `${error.kind}${feature}${error.driverCode === undefined ? '' : ` (${error.driverCode})`}: ${error.message}`
}

/* -------------------------------------------------------------------------- */
/* Value checks                                                               */
/* -------------------------------------------------------------------------- */

/** Schema problems of one wire value, prefixed with `label`; empty when it is canonical. */
export function checkShape<T>(schema: z.ZodType<T>, value: unknown, label: string): string[] {
  const scanned = scan(schema, value)
  return scanned.ok ? [] : [`${label}: ${scanned.error}`]
}

/** Hard checks every driver statement outcome must satisfy: at least one valid result, every result well-formed. */
export function checkOutcome(outcome: StatementOutcome): string[] {
  return checkOutcomeResults(outcome, 'outcome')
}

/** Checks one apiVersion 3 result set: shape, row width, `hasMore` only with columns, non-negative counters. */
export function checkResultSet(result: unknown, label = 'result set'): string[] {
  const problems = checkShape(resultSetSchema, result, label)
  if (problems.length > 0) return problems
  const set = result as ResultSet
  if (set.kind === 'rows') {
    const width = set.columns.length
    for (const [index, row] of set.rows.entries()) {
      if (row.length !== width) problems.push(`${label}: row ${index} has ${row.length} cells; expected ${width}`)
      for (const [cellIndex, cell] of row.entries()) problems.push(...checkShape(cellValueSchema, cell, `${label} row ${index} cell ${cellIndex}`))
    }
    if (set.hasMore && width === 0) problems.push(`${label}: hasMore is true without columns`)
  }
  return problems
}

export function checkDiagnostics(value: unknown, label = 'diagnostics'): string[] {
  return checkShape(diagnosticsSchema, value, label)
}

export function checkTransactionStatus(value: unknown, label = 'transaction status'): string[] {
  return checkShape(transactionStatusSchema, value, label)
}

export function checkRowsChunk(chunk: unknown, label = 'rows chunk'): string[] {
  const problems = checkShape(rowsChunkSchema, chunk, label)
  if (problems.length > 0) return problems
  const { rows, hasMore } = chunk as { rows: readonly CellValue[][]; hasMore: boolean }
  if (hasMore && rows.length === 0) problems.push(`${label}: hasMore is true without rows`)
  return problems
}

export function checkObjectDescription(description: unknown, label = 'object description'): string[] {
  return checkShape(objectDescriptionSchema, description, label)
}

export function checkPlanOutcome(plan: unknown, label = 'plan outcome'): string[] {
  return checkShape(planOutcomeSchema, plan, label)
}

export function checkProbeResult(probe: unknown, label = 'probe'): string[] {
  return checkShape(probeResultSchema, probe, label)
}

/** A driver failure must be a `DriverError`: known kind, string message, boolean retry flag, optional codes, featureId and details. */
export function checkDriverError(error: unknown, label = 'error'): string[] {
  const plain = asDriverError(error)
  if (plain === undefined) return [`${label}: not a DriverError (${describeFailure(error)})`]
  return checkShape(driverErrorSchema, plain, label)
}

/* -------------------------------------------------------------------------- */
/* Sample tables: error classification and lexical boundaries                  */
/* -------------------------------------------------------------------------- */

/** One native error and the kind its classifier must produce. `retryable` pins the flag when given. */
export interface ErrorSample {
  readonly label: string
  readonly error: unknown
  readonly kind: DriverErrorKind
  readonly retryable?: boolean
  readonly sqlState?: string
  readonly details?: Partial<DriverError['details']>
}

/**
 * Runs a product's `classifyError` over its error sample table. A sample fails when the kind (or
 * the pinned retry flag / SQLSTATE / detail fields) differs, and — the contract every driver owes —
 * when a failure that carries a server code is classified `unknown`.
 */
export function checkErrorSamples(
  classifier: (error: unknown) => DriverError, samples: readonly ErrorSample[], label = 'error samples',
): string[] {
  const problems: string[] = []
  for (const sample of samples) {
    const prefix = `${label}[${sample.label}]`
    let classified: DriverError | undefined
    try { classified = asDriverError(classifier(sample.error)) } catch (error) { problems.push(`${prefix}: classifier threw ${describeFailure(error)}`); continue }
    if (classified === undefined) { problems.push(`${prefix}: not a DriverError`); continue }
    problems.push(...checkShape(driverErrorSchema, classified, prefix))
    if (classified.kind !== sample.kind) problems.push(`${prefix}: expected kind ${sample.kind}, got ${classified.kind}`)
    if (classified.kind === 'unknown' && hasServerCode(sample.error)) problems.push(`${prefix}: a failure with a server code must never be unknown`)
    if (sample.retryable !== undefined && classified.retryable !== sample.retryable) problems.push(`${prefix}: expected retryable ${String(sample.retryable)}`)
    if (sample.sqlState !== undefined && classified.sqlState !== sample.sqlState) problems.push(`${prefix}: expected sqlState ${sample.sqlState}, got ${String(classified.sqlState)}`)
    if (sample.details !== undefined) {
      for (const [key, expected] of Object.entries(sample.details)) {
        if (expected === undefined) continue
        const actual = classified.details?.[key as keyof NonNullable<DriverError['details']>]
        if (actual !== expected) problems.push(`${prefix}: expected details.${key} ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
      }
    }
  }
  return problems
}

/** A script and the exact statements the splitter must produce, in order. */
export interface LexicalSample { readonly sql: string; readonly statements: readonly string[] }

/** Runs the SQL splitter over a product's lexical sample table; any difference in count or text is a problem. */
export function checkLexicalSamples(profile: SqlAuthoringProfile, samples: readonly LexicalSample[], label = 'lexical samples'): string[] {
  const problems: string[] = []
  for (const [index, sample] of samples.entries()) {
    let actual: string[]
    try { actual = splitSqlBoundaries(sample.sql, profile).map((range) => range.sql) } catch (error) {
      problems.push(`${label}[${index}]: ${error instanceof SqlBoundaryError ? error.message : describeFailure(error)}`)
      continue
    }
    if (actual.length !== sample.statements.length || actual.some((statement, at) => statement !== sample.statements[at])) {
      problems.push(`${label}[${index}]: expected ${JSON.stringify(sample.statements)}, got ${JSON.stringify(actual)}`)
    }
  }
  return problems
}

/* -------------------------------------------------------------------------- */
/* Contract suite                                                             */
/* -------------------------------------------------------------------------- */

export interface ContractSamples {
  readonly execute?: { readonly sql: string; readonly params?: readonly CellValue[]; readonly paramModes?: readonly ParamMode[]; readonly maxRows?: number; readonly continuable?: boolean }
  readonly namespace?: readonly string[]
  readonly describe?: ObjectRef
  readonly ddl?: ObjectRef
  readonly routineSource?: ObjectRef
  readonly search?: { readonly text: string; readonly namespace?: readonly string[]; readonly limit?: number }
  readonly explain?: string
  readonly edit?: EditBuildRequest
  /** A read that yields more rows than `maxRows` so the continuation facet can be exercised to exhaustion. */
  readonly longRead?: string
  /** A `CALL` / anonymous block with several result sets or OUT parameters (checked only when given). */
  readonly multiResult?: { readonly sql: string; readonly params?: readonly CellValue[]; readonly paramModes?: readonly ParamMode[]; readonly resultSets: number; readonly outParams?: readonly string[] }
  /** A statement the server rejects with a data-level error (used to observe `status().aborted`). */
  readonly failingStatement?: string
}

export interface ContractHarness {
  /** A connected, usable session for one product of the contribution. */
  readonly connect: (product: ProductManifest) => Promise<DriverSession>
  /** Defaults to `session.close()`; a failing close never fails the suite. */
  readonly close?: (session: DriverSession) => Promise<void>
  /** Feature ids the installed core registers; defaults to the ids the manifests declare. */
  readonly knownFeatureIds?: Iterable<string>
  /** Feature ids every product must declare; defaults to `REQUIRED_FEATURE_IDS`. */
  readonly requiredFeatureIds?: Iterable<string>
  /** Product ids to cover; defaults to every product. */
  readonly products?: readonly string[]
  /** Inputs the harness can serve. A feature without the sample it needs is checked for presence only. */
  readonly samples?: ContractSamples
  readonly signal?: AbortSignal
  /** The product's error sample table; checked when given (see `checkErrorSamples`). */
  readonly errorSamples?: readonly ErrorSample[]
  /** The product's lexical sample table; checked when given (see `checkLexicalSamples`). */
  readonly lexicalSamples?: readonly LexicalSample[]
}

export interface FeatureContract {
  readonly id: string
  readonly declared: boolean
  readonly available: boolean
  readonly probeState: FeatureState['state'] | 'missing'
  readonly facet: 'present' | 'absent'
  /** True when the suite called the feature path and validated the result. */
  readonly exercised: boolean
}

export interface ProductContract {
  readonly productId: string
  readonly serverVersion: string
  readonly features: readonly FeatureContract[]
}

/** Thrown once at the end of a failing run with every problem, so a test reports the whole picture. */
export class ContractViolationError extends Error {
  readonly problems: readonly string[]
  constructor(problems: readonly string[]) {
    super(`driver contract: ${problems.length} problem(s)\n  - ${problems.join('\n  - ')}`)
    this.name = 'ContractViolationError'
    this.problems = problems
  }
}

type FeatureCall = (session: DriverSession, samples: ContractSamples, signal: AbortSignal) => Promise<unknown>
type FeatureValidate = (value: unknown, label: string) => string[]

/**
 * Where a feature lives on a session: a base method (`execute`, `cancel`), a facet object under
 * `session.facets`, or one member method of that facet (for example `facets.catalog.ddl`).
 */
export type FeatureSurface =
  | { readonly kind: 'session'; readonly member: 'execute' | 'cancel' }
  | { readonly kind: 'facet'; readonly facet: keyof DriverSessionFacets; readonly member?: string }

export interface FeaturePath {
  readonly surface: FeatureSurface
  /** The call that must work (available) or refuse with `unsupported` + `featureId` (unavailable). */
  readonly call: FeatureCall
  /** `always`: called for an available feature without further input; `sample`: only with a harness sample; `never`: presence only. */
  readonly exercise: 'always' | 'sample' | 'never'
  readonly validate: FeatureValidate
}

/** Human-readable location of a feature surface, used in contract problem reports. */
export function describeFeatureSurface(surface: FeatureSurface): string {
  if (surface.kind === 'session') return surface.member
  return surface.member === undefined ? `facets.${surface.facet}` : `facets.${surface.facet}.${surface.member}`
}

/** Raised by a feature call that needs a sample the harness did not provide. */
class SampleRequired extends Error {
  constructor() { super('the harness provided no sample for this feature') }
}

const booleanResult: FeatureValidate = (value, label) => (typeof value === 'boolean' ? [] : [`${label}: expected a boolean, got ${typeof value}`])
const stringResult: FeatureValidate = (value, label) => (typeof value === 'string' ? [] : [`${label}: expected a string, got ${typeof value}`])
const arrayResult = (schema: z.ZodType<unknown>): FeatureValidate => (value, label) => {
  if (!Array.isArray(value)) return [`${label}: expected an array, got ${typeof value}`]
  return value.flatMap((entry: unknown, index: number) => checkShape(schema, entry, `${label}[${index}]`))
}
const sampleOr = <T>(sample: T | undefined, fallback: T): T => sample ?? fallback
const transactionStatusResult: FeatureValidate = (value, label) => checkTransactionStatus(value, label)

export const FEATURE_PATHS: Readonly<Record<string, FeaturePath>> = Object.freeze({
  'query.execute': {
    surface: { kind: 'session', member: 'execute' }, exercise: 'sample', validate: (value, label) => checkOutcome(value as StatementOutcome).map((problem) => `${label}: ${problem}`),
    call: async (session, samples, signal) => {
      const sample = samples.execute ?? { sql: 'SELECT 1' }
      return await session.execute({
        sql: sample.sql, ...(sample.params === undefined ? {} : { params: sample.params }),
        ...(sample.paramModes === undefined ? {} : { paramModes: sample.paramModes }),
        maxRows: sampleOr(sample.maxRows, 10), fetchSize: 10, offset: 0, continuable: sample.continuable === true, signal,
      })
    },
  },
  'query.cancel': { surface: { kind: 'session', member: 'cancel' }, exercise: 'never', validate: booleanResult, call: async (session) => { await session.cancel('user'); return true } },
  'result.continue': {
    surface: { kind: 'facet', facet: 'continuation' }, exercise: 'sample', validate: (value, label) => checkRowsChunk(value, label),
    call: async (session, samples, signal) => {
      const continuation = session.facets.continuation!
      const sql = samples.longRead
      if (sql === undefined) throw new SampleRequired()
      const label = 'result.continue'
      // Read one batch, then drain the cursor: every chunk validates and `hasMore` must end false.
      const outcome = await session.execute({ sql, maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
      const problems = checkOutcome(outcome).map((problem) => `${label}: ${problem}`)
      if (problems.length > 0) throw new Error(problems.join('; '))
      const first = outcome.results[0]!
      if (first.kind !== 'rows' || !first.hasMore) throw new Error(`${label}: the long read did not report more rows (hasMore false)`)
      let chunk = await continuation.fetch({ maxRows: 2, fetchSize: 2, signal })
      let rounds = 0
      while (chunk.hasMore) {
        if (chunk.rows.length === 0) throw new Error(`${label}: a chunk with hasMore carried no rows`)
        chunk = await continuation.fetch({ maxRows: 2, fetchSize: 2, signal })
        if (++rounds > 10_000) throw new Error(`${label}: the cursor never exhausted`)
      }
      await continuation.close()
      return chunk
    },
  },
  'transaction.managed': {
    surface: { kind: 'facet', facet: 'transaction' }, exercise: 'always', validate: transactionStatusResult,
    call: async (session, samples, signal) => {
      const transaction = session.facets.transaction!
      await transaction.begin(signal)
      try {
        const open = await transaction.status()
        if (!open.open) throw new Error('status() reported a closed transaction right after begin()')
        if (open.aborted) throw new Error('status() reported aborted right after begin()')
        if (samples.failingStatement !== undefined) {
          await session.execute({ sql: samples.failingStatement, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal }).catch(() => undefined)
          const after = await transaction.status()
          // A failed statement either aborts the transaction (PG) or leaves it open (MySQL/Oracle/SQLite); it never closes it.
          if (!after.open && !after.aborted) throw new Error('status() reported the transaction closed after a failed statement')
          const commitTag = await transaction.commit(signal)
          if (commitTag.commandTag !== 'COMMIT' && commitTag.commandTag !== 'ROLLBACK') throw new Error(`commit() returned ${String(commitTag.commandTag)}`)
          const closed = await transaction.status()
          if (closed.open || closed.aborted) throw new Error('status() still reports an open transaction after commit()')
          return closed
        }
        const commitTag = await transaction.commit(signal)
        if (commitTag.commandTag !== 'COMMIT') throw new Error(`commit() of a healthy transaction returned ${String(commitTag.commandTag)}`)
        const closed = await transaction.status()
        if (closed.open) throw new Error('status() still reports an open transaction after commit()')
        return closed
      } finally {
        if ((await transaction.status()).open) await transaction.rollback(signal).catch(() => undefined)
      }
    },
  },
  'catalog.browse': {
    surface: { kind: 'facet', facet: 'catalog' }, exercise: 'always',
    validate: (value, label) => {
      const { namespaces: spaces, objects } = value as { namespaces: unknown; objects: unknown }
      return [...arrayResult(namespaceInfoSchema)(spaces, `${label}.namespaces`), ...arrayResult(objectInfoSchema)(objects, `${label}.objects`)]
    },
    call: async (session, samples, signal) => ({
      namespaces: await session.facets.catalog!.namespaces(signal),
      objects: await session.facets.catalog!.objects(sampleOr(samples.namespace, []), {}, signal),
    }),
  },
  'catalog.ddl': {
    surface: { kind: 'facet', facet: 'catalog', member: 'ddl' }, exercise: 'sample', validate: stringResult,
    call: async (session, samples, signal) => {
      const ref = samples.ddl ?? samples.describe
      if (ref === undefined) throw new SampleRequired()
      return await session.facets.catalog!.ddl!(ref, signal)
    },
  },
  'catalog.routines': {
    surface: { kind: 'facet', facet: 'catalog', member: 'routines' }, exercise: 'always',
    validate: (value, label) => {
      const { routines, source } = value as { routines: unknown; source: unknown }
      return [
        ...arrayResult(routineInfoSchema)(routines, `${label}.routines`),
        ...(source === undefined ? [] : checkShape(routineSourceSchema, source, `${label}.routineSource`)),
      ]
    },
    call: async (session, samples, signal) => {
      const routines = await session.facets.catalog!.routines!(sampleOr(samples.namespace, []), {}, signal)
      const ref = samples.routineSource
      const source = ref === undefined || session.facets.catalog!.routineSource === undefined ? undefined : await session.facets.catalog!.routineSource!(ref, signal)
      return { routines, source }
    },
  },
  'catalog.search': {
    surface: { kind: 'facet', facet: 'catalog', member: 'search' }, exercise: 'always', validate: arrayResult(objectInfoSchema),
    call: async (session, samples, signal) => await session.facets.catalog!.search!(samples.search?.text ?? '', samples.search?.namespace, sampleOr(samples.search?.limit, 5), {}, signal),
  },
  'planner.estimated': {
    surface: { kind: 'facet', facet: 'planner' }, exercise: 'always', validate: checkPlanOutcome,
    call: async (session, samples, signal) => await session.facets.planner!.explain(samples.explain ?? 'SELECT 1', { analyze: false, signal }),
  },
  'planner.analyze': {
    surface: { kind: 'facet', facet: 'planner' }, exercise: 'never', validate: checkPlanOutcome,
    call: async (session, samples, signal) => await session.facets.planner!.explain(samples.explain ?? 'SELECT 1', { analyze: true, signal }),
  },
  'session.list': {
    surface: { kind: 'facet', facet: 'sessions' }, exercise: 'always', validate: arrayResult(serverSessionSchema),
    call: async (session, _samples, signal) => await session.facets.sessions!.list(signal),
  },
  'session.kill': {
    surface: { kind: 'facet', facet: 'sessions' }, exercise: 'never', validate: booleanResult,
    call: async (session, _samples, signal) => { await session.facets.sessions!.kill(0, { mode: 'cancel' }, signal); return true },
  },
  'data.edit': {
    surface: { kind: 'facet', facet: 'edit' }, exercise: 'sample', validate: (value, label) => checkShape(editPlanSchema, value, label),
    call: async (session, samples) => {
      if (samples.edit === undefined) throw new SampleRequired()
      return await session.facets.edit!.build(samples.edit)
    },
  },
})

/** The session member a feature path points at, or undefined when the driver does not provide it. */
export function featureMember(session: DriverSession, featurePath: FeaturePath): unknown {
  const surface = featurePath.surface
  if (surface.kind === 'session') {
    const member = (session as unknown as Record<string, unknown>)[surface.member]
    return typeof member === 'function' ? member : undefined
  }
  const facet = session.facets[surface.facet]
  if (facet === undefined) return undefined
  if (surface.member === undefined) return facet
  const member = (facet as unknown as Record<string, unknown>)[surface.member]
  return typeof member === 'function' ? member : undefined
}

export function describeFailure(error: unknown): string {
  if (isDriverError(error)) return describeError(error)
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** Checks every result of a v3 outcome: shapes, row widths, `hasMore` only with columns, counters non-negative. */
export function checkOutcomeResults(outcome: StatementOutcome, label: string): string[] {
  const problems = checkShape(statementOutcomeSchema, outcome, label)
  if (problems.length > 0) return problems
  outcome.results.forEach((result, index) => problems.push(...checkResultSet(result, `${label}.results[${index}]`)))
  return problems
}

/**
 * The §1.12 cross-checks that need more than one call: a multi-result statement's result count and OUT
 * parameters, `bytes.length` against the base64 payload, and the sample tables. Returns problems.
 */
export function checkStatementInvariants(outcome: StatementOutcome, label = 'outcome'): string[] {
  const problems: string[] = []
  for (const [index, result] of outcome.results.entries()) {
    if (result.kind !== 'rows') continue
    result.rows.forEach((row, rowIndex) => row.forEach((cell, columnIndex) => {
      if (cell.kind === 'bytes' && base64Length(cell.base64) !== cell.length) {
        problems.push(`${label}.results[${index}] row ${rowIndex} cell ${columnIndex}: bytes.length ${cell.length} does not match the base64 payload (${base64Length(cell.base64)})`)
      }
    }))
  }
  return problems
}

function base64Length(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(base64.length * 3 / 4) - padding)
}

/** `buildBatch` must bind exactly columns × rows parameters; the harness sample provides the insert shape. */
export async function checkBuildBatch(session: DriverSession, sample: EditBuildRequest, label = 'buildBatch'): Promise<string[]> {
  const edit = session.facets.edit
  if (edit?.buildBatch === undefined) return []
  const plan = await edit.buildBatch([sample, sample, sample])
  const problems = checkShape(editPlanSchema, plan, label)
  if (problems.length > 0) return problems
  const statement = plan.statements[0]
  if (statement === undefined) return [`${label}: produced no statement`]
  if (statement.params.length !== sampleParams(sample) * 3) problems.push(`${label}: expected ${sampleParams(sample) * 3} bound parameters, got ${statement.params.length}`)
  return problems
}

function sampleParams(request: EditBuildRequest): number {
  return request.operation.kind === 'insert' ? Object.keys(request.operation.values).length : 0
}

async function runContractForProduct(product: ProductManifest, harness: ContractHarness, problems: string[]): Promise<ProductContract> {
  const prefix = `[${product.id}]`
  const report = (problem: string): void => { problems.push(`${prefix} ${problem}`) }
  const signal = harness.signal ?? new AbortController().signal
  const session = await harness.connect(product)
  const features: FeatureContract[] = []
  try {
    if (typeof session.dialect?.quoteIdentifier !== 'function') report('the session exposes no dialect.quoteIdentifier')
    const probe = await session.probe(signal)
    for (const problem of checkProbeResult(probe, 'probe')) report(problem)
    if (!isProbeShape(probe)) throw new Error(`probe returned ${describeFailure(probe)}`)
    const declaredIds = new Set(Object.keys(product.features))
    for (const id of Object.keys(probe.features)) if (!declaredIds.has(id)) report(`probe reports feature "${id}" that the manifest does not declare`)
    const samples = harness.samples ?? {}
    const limits = (id: string): JsonValue | undefined => probe.features[id]?.state === 'supported' ? probe.features[id]?.limits : undefined

    // The three-way agreement of continuation: manifest limits, the facet, and what execute reports.
    const continueLimits = limits('result.continue')
    const hasContinuation = session.facets.continuation !== undefined
    if (declaredIds.has('result.continue') && product.features['result.continue']?.available === true) {
      if (!hasContinuation) report('result.continue is declared available but the session has no continuation facet')
      else if (typeof session.facets.continuation!.next !== 'function' && typeof continueLimits === 'object' && continueLimits !== null && (continueLimits as { nextResultSet?: unknown }).nextResultSet === true) {
        report('result.continue limits promise nextResultSet but the continuation facet has no next()')
      }
    }
    if (typeof continueLimits === 'object' && continueLimits !== null) {
      const mode = (continueLimits as { mode?: unknown }).mode
      if (mode === 'offset' && session.dialect.paginateRead === undefined) report('result.continue limits say offset but the session dialect has no paginateRead')
    }
    if (declaredIds.has('transaction.managed') && session.facets.transaction !== undefined && typeof session.facets.transaction.status !== 'function') {
      report('transaction.managed is declared but the transaction facet has no status()')
    }

    for (const [id, declared] of Object.entries(product.features)) {
      const featurePath = FEATURE_PATHS[id]
      if (featurePath === undefined) { report(`feature "${id}" has no contract path`); continue }
      const facetPresent = featureMember(session, featurePath) !== undefined
      const state = probe.features[id]
      const probeState: FeatureContract['probeState'] = state === undefined ? 'missing' : state.state
      let exercised = false
      const finish = (...issues: string[]): void => {
        features.push({ id, declared: true, available: declared.available, probeState, facet: facetPresent ? 'present' : 'absent', exercised })
        for (const issue of issues) report(issue)
      }
      if (state === undefined) { finish(`probe did not report declared feature "${id}"`); continue }
      if (!declared.available) {
        if (state.state !== 'unavailable') { finish(`feature "${id}" is declared unavailable but the probe reports ${state.state}`); continue }
        if (!facetPresent) { finish(); continue }
        try {
          await featurePath.call(session, samples, signal)
          finish(`feature "${id}" is declared unavailable but its path (${describeFeatureSurface(featurePath.surface)}) did not refuse`)
        } catch (error) {
          if (isDriverError(error) && error.kind === 'unsupported' && error.featureId === id) finish()
          else finish(`feature "${id}" refused with ${describeFailure(error)}; expected DriverError { kind: 'unsupported', featureId: '${id}' }`)
        }
        continue
      }
      if (!facetPresent) { finish(`feature "${id}" is declared available but the session has no ${describeFeatureSurface(featurePath.surface)}`); continue }
      if (state.state === 'unknown') { finish(`probe reports "unknown" for declared feature "${id}"`); continue }
      if (state.state === 'unavailable') {
        finish(...(state.reason === undefined ? [`probe reports an unavailable feature "${id}" without a reason`] : []))
        continue
      }
      if (featurePath.exercise !== 'always' && featurePath.exercise !== 'sample') { finish(); continue }
      try {
        const value = await featurePath.call(session, samples, signal)
        exercised = true
        finish(...featurePath.validate(value, `feature "${id}"`))
      } catch (error) {
        if (error instanceof SampleRequired) { finish(); continue }
        finish(`feature "${id}" failed while being exercised: ${describeFailure(error)}`)
      }
    }

    // Multi-result statements and OUT parameters when the harness offers a sample.
    if (samples.multiResult !== undefined && declaredIds.has('query.execute')) {
      const multi = samples.multiResult
      try {
        const outcome = await session.execute({
          sql: multi.sql, ...(multi.params === undefined ? {} : { params: multi.params }), ...(multi.paramModes === undefined ? {} : { paramModes: multi.paramModes }),
          maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal,
        })
        for (const problem of checkOutcomeResults(outcome, 'multi-result outcome')) report(problem)
        const next = session.facets.continuation?.next
        let count = outcome.results.length
        if (next !== undefined) {
          while (count < multi.resultSets) {
            const more = await next()
            if (more === undefined) break
            for (const problem of checkResultSet(more, `multi-result results[${count}]`)) report(problem)
            count += 1
          }
          await session.facets.continuation!.close().catch(() => undefined)
        }
        if (count !== multi.resultSets) report(`multi-result statement produced ${count} result set(s); expected ${multi.resultSets}`)
        if (multi.outParams !== undefined) {
          const names = Object.keys(outcome.outParams ?? {}).sort()
          const expected = [...multi.outParams].sort()
          if (JSON.stringify(names) !== JSON.stringify(expected)) report(`outParams were ${JSON.stringify(names)}; expected ${JSON.stringify(expected)}`)
        }
      } catch (error) {
        report(`multi-result statement failed: ${describeFailure(error)}`)
      }
    }
    if (samples.edit !== undefined && session.facets.edit?.buildBatch !== undefined) {
      for (const problem of await checkBuildBatch(session, samples.edit)) report(problem)
    }
    return { productId: product.id, serverVersion: String(probe.serverVersion ?? ''), features }
  } finally {
    await (harness.close ?? ((owned: DriverSession) => owned.close()))(session).catch(() => undefined)
  }
}

function isProbeShape(probe: unknown): probe is { features: Record<string, FeatureState>; serverVersion: string } {
  return typeof probe === 'object' && probe !== null && typeof (probe as { features?: unknown }).features === 'object'
}

/**
 * Runs the contract checks for every product of `contribution` against the sessions `harness.connect`
 * returns: manifest validity (apiVersion 3, required features, limits structure), the three-way
 * capability agreement, every feature path, the §1.12 statement invariants and — when the harness
 * provides them — the product's error and lexical sample tables. Throws one `ContractViolationError`
 * listing every problem; resolves to the per-product feature table when the DriverPack honours its
 * manifest.
 */
export async function runContractSuite(contribution: DriverContribution, harness: ContractHarness): Promise<readonly ProductContract[]> {
  const problems: string[] = []
  const manifest = contribution?.manifest
  if (manifest === undefined) throw new ContractViolationError(['contribution has no manifest'])
  const knownFeatureIds = new Set(harness.knownFeatureIds ?? manifest.products.flatMap((product) => Object.keys(product.features)))
  for (const issue of validateManifest(manifest, knownFeatureIds, { requiredFeatureIds: harness.requiredFeatureIds })) problems.push(`manifest ${issue.path}: ${issue.message}`)
  if (typeof contribution.load !== 'function') problems.push('contribution.load is not a function')
  const runtime = await (async () => { try { return await (typeof contribution.load === 'function' ? contribution.load(manifest.products[0]!.id) : undefined) } catch { return undefined } })()
  if (runtime !== undefined && typeof (runtime as ProductRuntime).classifyError === 'function' && harness.errorSamples !== undefined) {
    for (const problem of checkErrorSamples((runtime as ProductRuntime).classifyError, harness.errorSamples)) problems.push(problem)
  }
  if (harness.lexicalSamples !== undefined) {
    for (const product of manifest.products) for (const problem of checkLexicalSamples(product.authoring, harness.lexicalSamples, `[${product.id}] lexical samples`)) problems.push(problem)
  }
  if (problems.length > 0) throw new ContractViolationError(problems)
  const selected = harness.products === undefined ? manifest.products : manifest.products.filter((product) => harness.products!.includes(product.id))
  if (selected.length === 0) throw new ContractViolationError(['no product selected'])
  const results: ProductContract[] = []
  for (const product of selected) {
    try { results.push(await runContractForProduct(product, harness, problems)) } catch (error) {
      problems.push(`[${product.id}] harness failed: ${describeFailure(error)}`)
    }
  }
  if (problems.length > 0) throw new ContractViolationError(problems)
  return results
}
