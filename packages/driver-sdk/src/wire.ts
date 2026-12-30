/**
 * Serialisable public contracts of dsh-data-center's Driver SDK (apiVersion 3).
 *
 * Nothing here imports a Host or Client implementation. Core, drivers and the browser compile the
 * same definitions; every persisted and transported shape is validated by the zod schema exported
 * next to its TypeScript type.
 */
import { z } from 'zod'

/* -------------------------------------------------------------------------- */
/* Identity, JSON and plain data                                              */
/* -------------------------------------------------------------------------- */

declare const brand: unique symbol
/** Nominal string identifier; values crossing JSON stay ordinary strings. */
export type Brand<T extends string> = string & { readonly [brand]: T }
export type ConnectionId = Brand<'ConnectionId'>
export type RunId = Brand<'RunId'>
export type ResultId = Brand<'ResultId'>
export type TransactionId = Brand<'TransactionId'>
export type TaskId = Brand<'TaskId'>
export type ArtifactId = Brand<'ArtifactId'>
export type LeaseId = Brand<'LeaseId'>
export type FeatureId = Brand<'FeatureId'>
export type DriverId = Brand<'DriverId'>
export type ProductId = Brand<'ProductId'>

export const id = <T extends string>(value: string): Brand<T> => value as Brand<T>
export const connectionId = (value: string): ConnectionId => id<'ConnectionId'>(value)
export const runId = (value: string): RunId => id<'RunId'>(value)
export const resultId = (value: string): ResultId => id<'ResultId'>(value)
export const transactionId = (value: string): TransactionId => id<'TransactionId'>(value)
export const taskId = (value: string): TaskId => id<'TaskId'>(value)
export const artifactId = (value: string): ArtifactId => id<'ArtifactId'>(value)
export const featureId = (value: string): FeatureId => id<'FeatureId'>(value)
export const driverId = (value: string): DriverId => id<'DriverId'>(value)
export const productId = (value: string): ProductId => id<'ProductId'>(value)

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
)
export const jsonObjectSchema: z.ZodType<JsonObject> = z.record(z.string(), jsonValueSchema)

/** A label may be already-localised text or a small language map. */
export type LocalizedText = string | Readonly<Record<string, string>>
export const localizedTextSchema: z.ZodType<LocalizedText> = z.union([z.string(), z.record(z.string(), z.string())])
export function localized(text: LocalizedText, language = 'zh'): string {
  if (typeof text === 'string') return text
  return text[language] ?? text.en ?? text.zh ?? Object.values(text)[0] ?? ''
}

/* -------------------------------------------------------------------------- */
/* Feature state and capabilities                                             */
/* -------------------------------------------------------------------------- */

export type FeatureIdString = string

export interface SupportedFeature {
  readonly state: 'supported'
  readonly limits?: JsonValue
  readonly note?: LocalizedText
}
export interface UnavailableFeature {
  readonly state: 'unavailable'
  readonly reason: 'unsupported' | 'version' | 'privilege' | 'configuration' | 'probe-failed'
  readonly message?: LocalizedText
}
export interface UnknownFeature {
  readonly state: 'unknown'
}
export type FeatureState = SupportedFeature | UnavailableFeature | UnknownFeature
const supportedFeatureSchema: z.ZodType<SupportedFeature> = z.object({
  state: z.literal('supported'), limits: jsonValueSchema.optional(), note: localizedTextSchema.optional(),
})
const unavailableFeatureSchema: z.ZodType<UnavailableFeature> = z.object({
  state: z.literal('unavailable'),
  reason: z.enum(['unsupported', 'version', 'privilege', 'configuration', 'probe-failed']),
  message: localizedTextSchema.optional(),
})
export const featureStateSchema: z.ZodType<FeatureState> = z.union([
  supportedFeatureSchema, unavailableFeatureSchema, z.object({ state: z.literal('unknown') }),
])

export interface DeclaredFeature {
  readonly available: boolean
  readonly minServerVersion?: string
  /** Static facts for the corresponding registered FeatureDefinition (for example `{mode:'offset'}`). */
  readonly limits?: JsonValue
}
export const declaredFeatureSchema: z.ZodType<DeclaredFeature> = z.object({
  available: z.boolean(), minServerVersion: z.string().optional(), limits: jsonValueSchema.optional(),
}).strict()

export interface EffectiveCapabilities {
  readonly driverId: DriverId
  readonly productId: ProductId
  readonly productLabel: LocalizedText
  readonly driverVersion: string
  readonly serverVersion: string
  readonly versionSupported: boolean
  readonly facts: {
    readonly readOnlyEnforcement: 'server' | 'policy-only'
    readonly stringEscapes: 'backslash' | 'standard' | 'unknown'
    readonly [key: string]: JsonValue
  }
  readonly features: Readonly<Record<string, FeatureState>>
  readonly probedAt: number
}
export const effectiveCapabilitiesSchema = z.object({
  driverId: z.string().min(1), productId: z.string().min(1), productLabel: localizedTextSchema,
  driverVersion: z.string().min(1), serverVersion: z.string(), versionSupported: z.boolean(),
  facts: z.object({
    readOnlyEnforcement: z.enum(['server', 'policy-only']),
    stringEscapes: z.enum(['backslash', 'standard', 'unknown']),
  }).catchall(jsonValueSchema),
  features: z.record(z.string(), featureStateSchema),
  probedAt: z.number().finite(),
}) as unknown as z.ZodType<EffectiveCapabilities>

export interface ProbeResult {
  readonly serverVersion: string
  readonly features: Readonly<Record<string, FeatureState>>
  readonly facts: EffectiveCapabilities['facts']
}
export const probeResultSchema: z.ZodType<ProbeResult> = z.object({
  serverVersion: z.string(), features: z.record(z.string(), featureStateSchema),
  facts: z.object({
    readOnlyEnforcement: z.enum(['server', 'policy-only']),
    stringEscapes: z.enum(['backslash', 'standard', 'unknown']),
  }).catchall(jsonValueSchema),
})

/* -------------------------------------------------------------------------- */
/* Canonical typed cell values                                                */
/* -------------------------------------------------------------------------- */

export type LogicalType =
  | 'bool' | 'integer' | 'number' | 'decimal' | 'text' | 'bytes' | 'date' | 'time' | 'timestamp'
  | 'timestamptz' | 'interval' | 'json' | 'array' | 'unknown'

/**
 * Canonical typed cell values.
 *
 * - `number` is always finite; the IEEE specials arrive as `float-special` so nothing downstream has to
 *   guess whether `null` meant NULL or NaN.
 * - `json.raw` is the server's own text: a JSON integer stays exact (`12345678901234567890` is never
 *   rounded through a JS number); the Client parses it lazily.
 * - `text` / `bytes` carry `truncated: true` when the driver cut them at the request's `maxCellBytes`.
 * - `opaque` carries `reason` (`unsupported-type` or `lob-truncated`) and `fullLength` when known.
 */
export type CellValue =
  | { readonly kind: 'null' }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'float-special'; readonly value: FloatSpecial }
  | { readonly kind: 'int64'; readonly value: string }
  | { readonly kind: 'decimal'; readonly value: string; readonly scale?: number }
  | { readonly kind: 'text'; readonly value: string; readonly truncated?: true }
  | { readonly kind: 'bytes'; readonly base64: string; readonly length: number; readonly truncated?: true }
  | { readonly kind: 'temporal'; readonly subtype: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval'; readonly value: string; readonly precision?: number }
  | { readonly kind: 'json'; readonly raw: string }
  | { readonly kind: 'array'; readonly elementType?: string; readonly value: readonly CellValue[] }
  | { readonly kind: 'opaque'; readonly typeName: string; readonly display: string; readonly reason?: OpaqueReason; readonly fullLength?: number }

export type OpaqueReason = 'unsupported-type' | 'lob-truncated'
export type FloatSpecial = 'NaN' | 'Infinity' | '-Infinity'

const nullCellSchema = z.object({ kind: z.literal('null') })
const boolCellSchema = z.object({ kind: z.literal('bool'), value: z.boolean() })
const numberCellSchema = z.object({ kind: z.literal('number'), value: z.number().finite() })
const floatSpecialCellSchema = z.object({ kind: z.literal('float-special'), value: z.enum(['NaN', 'Infinity', '-Infinity']) })
const int64CellSchema = z.object({ kind: z.literal('int64'), value: z.string().regex(/^-?\d+$/) })
const decimalCellSchema = z.object({ kind: z.literal('decimal'), value: z.string().regex(DECIMAL_TEXT_PATTERN), scale: z.number().int().nonnegative().optional() })
const textCellSchema = z.object({ kind: z.literal('text'), value: z.string(), truncated: z.literal(true).optional() })
const bytesCellSchema = z.object({
  kind: z.literal('bytes'), base64: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  length: z.number().int().nonnegative(), truncated: z.literal(true).optional(),
}).superRefine((cell, context) => {
  const padding = cell.base64.endsWith('==') ? 2 : cell.base64.endsWith('=') ? 1 : 0
  const decodedLength = Math.floor(cell.base64.length * 3 / 4) - padding
  if (decodedLength !== cell.length) {
    context.addIssue({ code: 'custom', path: ['length'], message: `bytes.length ${cell.length} does not match the ${decodedLength} decoded bytes of base64` })
  }
})
const temporalCellSchema = z.object({
  kind: z.literal('temporal'),
  subtype: z.enum(['date', 'time', 'timestamp', 'timestamptz', 'interval']),
  value: z.string(), precision: z.number().int().min(0).max(9).optional(),
})
const jsonCellSchema: z.ZodType<{ kind: 'json'; raw: string }> = z.object({ kind: z.literal('json'), raw: z.string() })
const arrayCellSchema: z.ZodType<{ kind: 'array'; elementType?: string; value: readonly CellValue[] }> = z.lazy(() => z.object({
  kind: z.literal('array'), elementType: z.string().optional(), value: z.array(cellValueSchema),
}))
const opaqueCellSchema = z.object({
  kind: z.literal('opaque'), typeName: z.string(), display: z.string(),
  reason: z.enum(['unsupported-type', 'lob-truncated']).optional(), fullLength: z.number().int().nonnegative().optional(),
})

export const cellValueSchema: z.ZodType<CellValue> = z.lazy(() => z.union([
  nullCellSchema, boolCellSchema, numberCellSchema, floatSpecialCellSchema, int64CellSchema, decimalCellSchema, textCellSchema,
  bytesCellSchema, temporalCellSchema, jsonCellSchema, arrayCellSchema, opaqueCellSchema,
]))

/* -------------------------------------------------------------------------- */
/* Column metadata, objects and plans                                         */
/* -------------------------------------------------------------------------- */

/**
 * One result or table column. `precision` / `scale` / `length` follow the server's declaration
 * (typmod, DECIMAL(p,s), NUMBER(p,s), VARCHAR(n)); `unsigned` for products that have it.
 */
export interface ColumnMetadata {
  readonly name: string
  /** Display label when it differs from `name` (an alias). */
  readonly label?: string
  readonly ordinal: number
  readonly nativeType: string
  readonly logicalType: LogicalType
  readonly nullable: boolean
  readonly editable: boolean
  readonly generated: boolean
  readonly identity: boolean
  readonly precision?: number
  readonly scale?: number
  readonly length?: number
  readonly unsigned?: boolean
  /** Column DEFAULT expression as the server spells it (table columns only). */
  readonly defaultValue?: string
  readonly comment?: string
  /** Which table column a result column comes from (JDBC getTableName/getColumnName); omitted when unknown. */
  readonly source?: { readonly namespace?: string; readonly table?: string; readonly column?: string }
}
export const columnMetadataSchema: z.ZodType<ColumnMetadata> = z.object({
  name: z.string(), label: z.string().optional(), ordinal: z.number().int().nonnegative(), nativeType: z.string(),
  logicalType: z.enum(['bool', 'integer', 'number', 'decimal', 'text', 'bytes', 'date', 'time', 'timestamp', 'timestamptz', 'interval', 'json', 'array', 'unknown']),
  nullable: z.boolean(), editable: z.boolean(), generated: z.boolean(), identity: z.boolean(),
  precision: z.number().int().optional(), scale: z.number().int().optional(), length: z.number().int().nonnegative().optional(),
  unsigned: z.boolean().optional(), defaultValue: z.string().optional(), comment: z.string().optional(),
  source: z.object({ namespace: z.string().optional(), table: z.string().optional(), column: z.string().optional() }).optional(),
})

/**
 * Catalog object kinds. `table` covers base, partitioned, temporary and foreign-product tables that
 * report themselves as tables; `foreign-table` and `materialized-view` are first-class where the
 * product distinguishes them. `package` / `package-body` are Oracle-style; `type`, `sequence`,
 * `trigger` and `synonym` exist where the product has them.
 */
export const OBJECT_KINDS = ['table', 'view', 'materialized-view', 'foreign-table', 'sequence', 'trigger', 'type', 'synonym',
  'procedure', 'function', 'package', 'package-body', 'other'] as const
export type ObjectKind = (typeof OBJECT_KINDS)[number]
export type RoutineKind = Extract<ObjectKind, 'procedure' | 'function' | 'package' | 'package-body'>
export const routineKindSchema = z.enum(['procedure', 'function', 'package', 'package-body'])
export interface ObjectRef {
  readonly namespace: readonly string[]
  readonly name: string
  readonly kind?: ObjectKind
}
export const objectRefSchema: z.ZodType<ObjectRef> = z.object({
  namespace: z.array(z.string()), name: z.string().min(1), kind: z.enum(OBJECT_KINDS).optional(),
}) as z.ZodType<ObjectRef>

export interface NamespaceInfo { readonly path: readonly string[]; readonly isDefault?: boolean }
export interface ObjectInfo {
  readonly name: string
  readonly kind: ObjectKind
  readonly schema?: string
  /** Table/view comment when the product reports one (MySQL/Oracle/PG). */
  readonly comment?: string
  /** Planner/statistics row estimate when the product exposes one (never an exact count). */
  readonly rowsEstimate?: number
  /** Product-specific extras the Client may show (Oracle `type` of a sequence, trigger table, …). */
  readonly details?: JsonObject
}
export const namespaceInfoSchema: z.ZodType<NamespaceInfo> = z.object({ path: z.array(z.string()), isDefault: z.boolean().optional() })
export const objectInfoSchema: z.ZodType<ObjectInfo> = z.object({
  name: z.string(), kind: z.enum(OBJECT_KINDS), schema: z.string().optional(),
  comment: z.string().optional(), rowsEstimate: z.number().nonnegative().optional(), details: jsonObjectSchema.optional(),
}) as z.ZodType<ObjectInfo>

export interface KeyInfo { readonly name: string; readonly columns: readonly string[] }
export interface ForeignKeyInfo extends KeyInfo {
  readonly references: { readonly namespace: readonly string[]; readonly table: string; readonly columns: readonly string[] }
  /** Referential action as the server spells it (`CASCADE`, `SET NULL`, `RESTRICT`, `NO ACTION`, `SET DEFAULT`). */
  readonly onDelete?: string
  readonly onUpdate?: string
}
export const foreignKeyInfoSchema: z.ZodType<ForeignKeyInfo> = z.object({
  name: z.string(), columns: z.array(z.string()),
  references: z.object({ namespace: z.array(z.string()), table: z.string(), columns: z.array(z.string()) }),
  onDelete: z.string().optional(), onUpdate: z.string().optional(),
})
export type IndexKind = 'primary' | 'unique' | 'nonUnique' | 'fulltext' | 'spatial'
export interface IndexColumn {
  readonly name: string
  readonly position: number
  /** Sort direction when the index declares one; `none` for products whose indexes are unordered. */
  readonly direction?: 'asc' | 'desc' | 'none'
}
export interface IndexInfo {
  readonly name: string
  readonly kind: IndexKind
  /** Ordered columns; `columnsOf(index)` gives the plain names. */
  readonly columns: readonly IndexColumn[]
  readonly partial?: boolean
  readonly method?: string
}
export const indexInfoSchema: z.ZodType<IndexInfo> = z.object({
  name: z.string(), kind: z.enum(['primary', 'unique', 'nonUnique', 'fulltext', 'spatial']),
  columns: z.array(z.object({ name: z.string(), position: z.number().int().nonnegative(), direction: z.enum(['asc', 'desc', 'none']).optional() })),
  partial: z.boolean().optional(), method: z.string().optional(),
})
/** The plain column names of an index, in key order. */
export function columnsOf(index: Pick<IndexInfo, 'columns'>): string[] { return index.columns.map((column) => column.name) }
export interface RowIdentity {
  readonly columns: readonly string[]
  readonly kind: 'primary-key' | 'unique-key' | 'rowid' | 'none'
}
export const rowIdentitySchema: z.ZodType<RowIdentity> = z.object({
  columns: z.array(z.string()), kind: z.enum(['primary-key', 'unique-key', 'rowid', 'none']),
}) as z.ZodType<RowIdentity>
/**
 * A non-primary, enforced UNIQUE index whose columns are all NOT NULL. These are safe as a row
 * locator only after the owner explicitly chooses one; `rowIdentity` may suggest the first one for
 * the editor, but Host mutations never accept that suggestion without confirmation.
 */
export interface UniqueKeyCandidate {
  readonly index: string
  readonly columns: readonly string[]
}
export const uniqueKeyCandidateSchema: z.ZodType<UniqueKeyCandidate> = z.object({
  index: z.string().min(1), columns: z.array(z.string().min(1)).min(1),
})

export interface CheckConstraintInfo { readonly name: string; readonly expression: string }
export const checkConstraintInfoSchema = z.object({ name: z.string(), expression: z.string() })
/** One trigger on the object; `timing` and `event` are the server's words (`BEFORE`, `AFTER`, `INSTEAD OF`; `INSERT`, `UPDATE`, `DELETE`). */
export interface TriggerSummary { readonly name: string; readonly timing: string; readonly event: string }
export const triggerSummarySchema = z.object({ name: z.string(), timing: z.string(), event: z.string() })
export interface PartitionInfo {
  /** Partitioning strategy as the server spells it (`RANGE`, `LIST`, `HASH`, …). */
  readonly strategy: string
  /** Partition key expression / column list as text. */
  readonly key?: string
}
export const partitionInfoSchema = z.object({ strategy: z.string(), key: z.string().optional() })

export interface ObjectDescription {
  readonly ref: ObjectRef
  readonly kind: ObjectKind
  readonly columns: readonly ColumnMetadata[]
  readonly indexes: readonly IndexInfo[]
  readonly foreignKeys: readonly ForeignKeyInfo[]
  readonly rowIdentity: RowIdentity
  /** Keys the owner may choose when there is no primary key / trusted rowid. */
  readonly rowIdentityCandidates?: readonly UniqueKeyCandidate[]
  /** Table-level CHECK constraints (column CHECKs are part of the column definition text); empty when none. */
  readonly checkConstraints: readonly CheckConstraintInfo[]
  /** Triggers on the object; empty when none or the product has none. */
  readonly triggers: readonly TriggerSummary[]
  /** Present for partitioned tables. */
  readonly partition?: PartitionInfo
  readonly comment?: string
}
export const objectDescriptionSchema: z.ZodType<ObjectDescription> = z.object({
  ref: objectRefSchema, kind: z.enum(OBJECT_KINDS) as z.ZodType<ObjectKind>, columns: z.array(columnMetadataSchema),
  indexes: z.array(indexInfoSchema),
  foreignKeys: z.array(foreignKeyInfoSchema) as z.ZodType<readonly ForeignKeyInfo[]>,
  rowIdentity: rowIdentitySchema, rowIdentityCandidates: z.array(uniqueKeyCandidateSchema).optional(),
  checkConstraints: z.array(checkConstraintInfoSchema), triggers: z.array(triggerSummarySchema),
  partition: partitionInfoSchema.optional(), comment: z.string().optional(),
}) as z.ZodType<ObjectDescription>

export interface RoutineInfo {
  readonly namespace: readonly string[]
  readonly name: string
  readonly kind: RoutineKind
  /** Argument types (and names where the server reports them) so overloads can be told apart: `(integer, text)`. */
  readonly signature?: string
  /** For packages: whether the body exists. */
  readonly hasBody?: boolean
}
/** `ref.name` may carry the signature (`name(signature)`) to pick one overload; `ref` returned is the one matched. */
export interface RoutineSource { readonly ref: ObjectRef; readonly source: string }
export const routineInfoSchema: z.ZodType<RoutineInfo> = z.object({
  namespace: z.array(z.string()), name: z.string(), kind: routineKindSchema, signature: z.string().optional(), hasBody: z.boolean().optional(),
})
export const routineSourceSchema: z.ZodType<RoutineSource> = z.object({ ref: objectRefSchema, source: z.string() })

export interface PlanSummary {
  readonly totalCost?: number
  readonly estimatedRows?: number
  readonly actualRows?: number
  readonly actualTimeMs?: number
  readonly text: string
}
/**
 * One node in a driver-neutral, depth-first execution plan. `operation` stays in the server's own
 * terminology; a driver never invents a generic operator that changes its meaning. Optional fields
 * are genuinely unknown for some engines / modes.
 */
export interface PlanNode {
  readonly depth: number
  readonly operation: string
  readonly table?: string
  readonly index?: string
  readonly estimatedRows?: number
  readonly actualRows?: number
  readonly cost?: number
  readonly actualTimeMs?: number
}
export interface PlanTable {
  readonly name: string
  readonly index?: string
  readonly estimatedRows?: number
  readonly actualRows?: number
}
export interface PlanTree {
  readonly nodes: readonly PlanNode[]
  readonly tables: readonly PlanTable[]
}
export interface PlanOutcome {
  readonly format: 'text' | 'json'
  readonly text: string
  readonly summary?: PlanSummary
  /** Driver-owned normalization of its raw plan; absent when the shape is not understood. */
  readonly tree?: PlanTree
  readonly raw?: JsonValue
}
export const planOutcomeSchema: z.ZodType<PlanOutcome> = z.object({
  format: z.enum(['text', 'json']), text: z.string(),
  summary: z.object({ totalCost: z.number().optional(), estimatedRows: z.number().optional(), actualRows: z.number().optional(), actualTimeMs: z.number().optional(), text: z.string() }).optional(),
  tree: z.object({
    nodes: z.array(z.object({
      depth: z.number().int().nonnegative(), operation: z.string(), table: z.string().optional(), index: z.string().optional(),
      estimatedRows: z.number().optional(), actualRows: z.number().optional(), cost: z.number().optional(), actualTimeMs: z.number().optional(),
    })),
    tables: z.array(z.object({ name: z.string(), index: z.string().optional(), estimatedRows: z.number().optional(), actualRows: z.number().optional() })),
  }).optional(),
  raw: jsonValueSchema.optional(),
})

export interface ServerSession {
  readonly id: string | number
  readonly user?: string
  readonly host?: string
  readonly namespace?: string | null
  readonly command?: string
  readonly state?: string | null
  readonly elapsedSeconds?: number
  readonly statement?: string | null
  readonly self?: boolean
  /** What the session is waiting on (PG `wait_event`, MySQL `PROCESSLIST.STATE`, V$SESSION.EVENT). */
  readonly waitEvent?: string | null
  /** Session ids holding locks this session waits for, when the product can resolve them. */
  readonly blockedBy?: readonly (string | number)[]
}
export const serverSessionSchema: z.ZodType<ServerSession> = z.object({
  id: z.union([z.string(), z.number()]), user: z.string().optional(), host: z.string().optional(),
  namespace: z.string().nullable().optional(), command: z.string().optional(), state: z.string().nullable().optional(),
  elapsedSeconds: z.number().optional(), statement: z.string().nullable().optional(), self: z.boolean().optional(),
  waitEvent: z.string().nullable().optional(), blockedBy: z.array(z.union([z.string(), z.number()])).optional(),
})
export type SessionKillMode = 'cancel' | 'terminate'
export interface SessionKillOptions { readonly mode: SessionKillMode }
/** `limits` of `session.kill`: which modes the product supports (`cancel` = stop the statement, `terminate` = end the session). */
export interface SessionKillLimits { readonly modes: readonly SessionKillMode[] }

/* -------------------------------------------------------------------------- */
/* Data editing                                                               */
/* -------------------------------------------------------------------------- */

export type EditOperation =
  | { readonly kind: 'insert'; readonly values: Readonly<Record<string, CellValue>> }
  /**
   * `expected` is the row as the editor read it (any subset of its columns). It widens the WHERE
   * clause so a row changed in between matches nothing: the apply reports zero affected rows and
   * the caller raises a conflict instead of overwriting. Columns the dialect cannot compare are skipped.
   */
  | { readonly kind: 'update'; readonly key: Readonly<Record<string, CellValue>>; readonly values: Readonly<Record<string, CellValue>>; readonly expected?: Readonly<Record<string, CellValue>> }
  | { readonly kind: 'delete'; readonly key: Readonly<Record<string, CellValue>>; readonly expected?: Readonly<Record<string, CellValue>> }

export interface EditBuildRequest {
  readonly table: ObjectRef
  readonly operation: EditOperation
  readonly columns: readonly ColumnMetadata[]
  readonly rowIdentity: RowIdentity
}
export interface BuiltStatement {
  /** SQL with this dialect's placeholders. In user-visible preview, values are rendered safely. */
  readonly sql: string
  readonly params: readonly CellValue[]
  /** A complete, safely rendered preview (the driver owns literal rendering). */
  readonly preview: string
  readonly summary: string
}
export interface EditPlan {
  readonly statements: readonly BuiltStatement[]
}
export const builtStatementSchema: z.ZodType<BuiltStatement> = z.object({
  sql: z.string(), params: z.array(cellValueSchema), preview: z.string(), summary: z.string(),
})
export const editPlanSchema: z.ZodType<EditPlan> = z.object({ statements: z.array(builtStatementSchema) })

/* -------------------------------------------------------------------------- */
/* Manifest and SQL authoring facts                                           */
/* -------------------------------------------------------------------------- */

export const STATEMENT_CATEGORIES = ['read', 'read-lock', 'insert', 'update', 'delete', 'create', 'alter', 'drop', 'grant', 'call',
  'maintain', 'transaction', 'explain', 'unknown'] as const
export type StatementCategory = (typeof STATEMENT_CATEGORIES)[number]

/** How a product spells a timestamp literal: bare text (`'2024-01-01 00:00:00'`), typed (`TIMESTAMP '…'`) or a function call. */
export type TimestampLiteral = 'bare' | 'typed' | { readonly function: string }

/** How a product spells literal values in generated SQL (INSERT export, previews). Pure data for the Client. */
export interface SqlLiteralProfile {
  readonly booleanLiteral: 'keywords' | 'integers'
  readonly bytesLiteral:
    | { readonly kind: 'hex-string' }                            // X'abcd' — standard SQL, MySQL, SQLite
    | { readonly kind: 'backslash-hex'; readonly cast?: string } // '\xabcd'::bytea — PostgreSQL
    | { readonly kind: 'function'; readonly name: string }       // HEXTORAW('abcd') — Oracle
  readonly arrayLiteral: 'json-text' | 'brace-list'              // '[1,2]' — '{1,2}'
  /** `timestamp` without time zone: bare text, typed (`TIMESTAMP '…'`) or a function. */
  readonly timestampLiteral: TimestampLiteral
  /** `timestamptz`: `typed` renders `TIMESTAMP '2024-01-01 00:00:00 +08:00'` (Oracle `TIMESTAMP '… TZH:TZM'`). */
  readonly timestamptzLiteral: TimestampLiteral
  /** `interval`: PG text (`interval '1 day 02:03:04'`) or ISO 8601 duration (`INTERVAL 'P1DT2H3M4S'`). */
  readonly intervalLiteral: 'unit-text' | 'iso-8601'
  /** `json`: text (`'{"a":1}'`) or a function (`JSON('…')`). */
  readonly jsonLiteral: 'text' | { readonly function: string }
}
const timestampLiteralSchema = z.union([z.literal('bare'), z.literal('typed'), z.object({ function: z.string().min(1) })])

export interface BlockCommentSyntax { readonly start: string; readonly end: string; readonly nested: boolean }

/** Lexical and classification facts of one product's SQL; version 2 is the apiVersion 3 shape. */
export interface SqlAuthoringProfile {
  readonly version: 2
  readonly editorLanguageId: string
  readonly identifierQuote: '"' | '`' | '['
  /** How the server resolves an unquoted identifier; omitted packs default to SQL-standard `upper`. */
  readonly identifierFolding?: 'upper' | 'lower' | 'case-insensitive'
  /** Non-alphanumeric punctuation accepted inside an unquoted identifier (for example `$` or `#`). */
  readonly identifierExtraChars?: string
  /** Whether an unquoted identifier may start with `_`; omitted means yes. */
  readonly identifierLeadingUnderscore?: boolean
  readonly stringQuote: "'"
  /** Additional characters that open a string literal (MySQL `"`); empty when none. */
  readonly extraStringQuotes: readonly string[]
  readonly stringEscape: 'standard' | 'backslash'
  /** Letters before the quote that open a string with backslash escapes regardless of `stringEscape` (PG `E`); empty when none. */
  readonly escapeStringPrefixes: readonly string[]
  readonly lineComments: readonly string[]
  /** `true` when a line comment needs whitespace (or end of line) after the marker, so `5--3` is `5 - (-3)` (MySQL). */
  readonly lineCommentRequiresWhitespace: boolean
  /**
   * Marker-level override for `lineCommentRequiresWhitespace`: when present, only these declared
   * line-comment markers require whitespace/control after them. This is needed for products such as
   * MySQL where `-- ` is whitespace-sensitive but `#` is not. When absent, the legacy boolean applies
   * to every marker. These markers must be members of `lineComments`.
   */
  readonly lineCommentWhitespaceMarkers?: readonly string[]
  readonly blockComments: readonly BlockCommentSyntax[]
  /** Comment openers whose body the server executes (MySQL `/*!`); empty when none. The marker is stripped and the body enters the statement skeleton. */
  readonly executableComments: readonly string[]
  readonly supportsDollarQuote: boolean
  /** A line on its own (`GO`, `/`) that ends the statement before it and is not part of any statement; empty string when none. */
  readonly batchTerminator: string
  /** Oracle `q'[…]'` literals: the body may contain quotes and semicolons. */
  readonly supportsQQuote?: boolean
  /** `BEGIN … END` / `DECLARE … BEGIN … END` at statement start is one PL/SQL block, never split at an inner `;`. */
  readonly anonymousBlock?: boolean
  /**
   * Words after `CREATE` that make the statement a routine body (`CREATE PROCEDURE … BEGIN … END`): the
   * body's inner `;` never ends the statement. Bodies written inside dollar quotes need no entry.
   */
  readonly routineObjectKeywords?: readonly string[]
  /**
   * Words that open a nesting level closed by a named `END <word>` or a bare `END` (BEGIN / CASE / LOOP / IF / REPEAT /
   * WHILE). `WHILE` belongs here only for products that close it with `END WHILE`; PL/SQL closes its loops with `END LOOP`.
   */
  readonly blockOpeners: readonly string[]
  /** Lexical classification facts. Policy and risk decisions stay in core. */
  readonly statementCategories: Readonly<Record<string, StatementCategory>>
  /** Regexes (case-insensitive, tested against the statement skeleton) that make a read statement lock rows (`FOR UPDATE`). */
  readonly lockingReadPatterns: readonly string[]
  /** Regexes (tested against the skeleton) that make a read statement write (`INTO OUTFILE`, `INTO TEMP`). */
  readonly writingReadPatterns: readonly string[]
  /** Leading keywords of statements that implicitly commit an open transaction (MySQL / Oracle DDL); empty when none. */
  readonly implicitCommitKeywords: readonly string[]
  /** Extra words for syntax highlight, upper-case. */
  readonly keywords: readonly string[]
  /**
   * Words that cannot be used as unquoted identifiers in this product. Optional for older packs;
   * when omitted, consumers fall back to `keywords`.
   */
  readonly reservedKeywords?: readonly string[]
  readonly literals: SqlLiteralProfile
}
export const sqlAuthoringProfileSchema: z.ZodType<SqlAuthoringProfile> = z.object({
  version: z.literal(2), editorLanguageId: z.string().min(1),
  identifierQuote: z.enum(['"', '`', '[']),
  identifierFolding: z.enum(['upper', 'lower', 'case-insensitive']).optional(),
  identifierExtraChars: z.string().optional(), identifierLeadingUnderscore: z.boolean().optional(),
  stringQuote: z.literal("'"), stringEscape: z.enum(['standard', 'backslash']),
  extraStringQuotes: z.array(z.string().min(1)), escapeStringPrefixes: z.array(z.string().min(1)),
  lineComments: z.array(z.string()),
  lineCommentRequiresWhitespace: z.boolean(),
  lineCommentWhitespaceMarkers: z.array(z.string().min(1)).optional(),
  blockComments: z.array(z.object({ start: z.string().min(1), end: z.string().min(1), nested: z.boolean() }).strict()),
  executableComments: z.array(z.string().min(1)),
  supportsDollarQuote: z.boolean(), batchTerminator: z.string(),
  supportsQQuote: z.boolean().optional(), anonymousBlock: z.boolean().optional(), routineObjectKeywords: z.array(z.string().min(1)).optional(),
  blockOpeners: z.array(z.string().min(1)),
  statementCategories: z.record(z.string(), z.enum(STATEMENT_CATEGORIES)),
  lockingReadPatterns: z.array(z.string().min(1)), writingReadPatterns: z.array(z.string().min(1)),
  implicitCommitKeywords: z.array(z.string().min(1)),
  keywords: z.array(z.string()),
  reservedKeywords: z.array(z.string()).optional(),
  literals: z.object({
    booleanLiteral: z.enum(['keywords', 'integers']),
    bytesLiteral: z.union([
      z.object({ kind: z.literal('hex-string') }).strict(),
      z.object({ kind: z.literal('backslash-hex'), cast: z.string().optional() }).strict(),
      z.object({ kind: z.literal('function'), name: z.string().min(1) }).strict(),
    ]),
    arrayLiteral: z.enum(['json-text', 'brace-list']),
    timestampLiteral: timestampLiteralSchema, timestamptzLiteral: timestampLiteralSchema,
    intervalLiteral: z.enum(['unit-text', 'iso-8601']),
    jsonLiteral: z.union([z.literal('text'), z.object({ function: z.string().min(1) }).strict()]),
  }).strict(),
}).strict()

export type FieldKind = 'text' | 'integer' | 'boolean' | 'enum' | 'path' | 'url' | 'keyValue'
/** Semantic hint for generic display (connection summaries, @mentions); never a authorisation or routing input. */
export type FieldRole = 'host' | 'port' | 'user' | 'database' | 'service' | 'path' | 'charset' | 'timezone' | 'sessionVariables'
export interface FieldOption { readonly value: string; readonly label: LocalizedText }
export interface FieldSpec {
  readonly key: string
  readonly label: LocalizedText
  readonly kind: FieldKind
  readonly role?: FieldRole
  readonly required?: boolean
  /** True for values shown masked (client key, token); never a substitute for a secret slot. */
  readonly sensitive?: boolean
  readonly default?: JsonValue
  readonly options?: readonly FieldOption[]
  readonly min?: number
  readonly max?: number
  readonly pattern?: string
  readonly placeholder?: string
  readonly help?: LocalizedText
  readonly section?: LocalizedText
  readonly visibleWhen?:
    | { readonly field: string; readonly equals: JsonValue }
    | { readonly field: string; readonly notEquals: JsonValue }
    | { readonly field: string; readonly in: readonly JsonValue[] }
}
export const fieldSpecSchema: z.ZodType<FieldSpec> = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9]*$/), label: localizedTextSchema, kind: z.enum(['text', 'integer', 'boolean', 'enum', 'path', 'url', 'keyValue']),
  role: z.enum(['host', 'port', 'user', 'database', 'service', 'path', 'charset', 'timezone', 'sessionVariables']).optional(),
  required: z.boolean().optional(), sensitive: z.boolean().optional(), default: jsonValueSchema.optional(),
  options: z.array(z.object({ value: z.string(), label: localizedTextSchema }).strict()).optional(),
  min: z.number().optional(), max: z.number().optional(), pattern: z.string().optional(),
  placeholder: z.string().optional(), help: localizedTextSchema.optional(), section: localizedTextSchema.optional(),
  visibleWhen: z.union([
    z.object({ field: z.string(), equals: jsonValueSchema }).strict(),
    z.object({ field: z.string(), notEquals: jsonValueSchema }).strict(),
    z.object({ field: z.string(), in: z.array(jsonValueSchema).min(1) }).strict(),
  ]).optional(),
}).strict() as z.ZodType<FieldSpec>

export interface NamespaceLevel {
  readonly key: string
  readonly label: LocalizedText
  /**
   * The level must resolve to a concrete value before a SQL tab may execute. MySQL sets this on its
   * single `database` level: its connection `database` field is optional, and MySQL cannot resolve
   * unqualified names without a default database. Levels without it may stay empty (product default).
   */
  readonly required?: boolean
}
export interface SecretSlotSpec { readonly key: string; readonly label: LocalizedText; readonly required: boolean; readonly multiline?: boolean }
export const namespaceLevelSchema: z.ZodType<NamespaceLevel> = z.object({ key: z.string(), label: localizedTextSchema, required: z.boolean().optional() }).strict()
export const secretSlotSchema: z.ZodType<SecretSlotSpec> = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9]*$/), label: localizedTextSchema, required: z.boolean(), multiline: z.boolean().optional(),
}).strict()

export interface ProductManifest {
  readonly id: ProductId
  readonly label: LocalizedText
  readonly description?: LocalizedText
  /**
   * Inline SVG shown beside connections of this product. One `<svg>` element drawn with its own
   * colours; scripts, event handlers and foreign content are refused at registration. The Client
   * renders it as data and falls back to a generic glyph when absent.
   */
  readonly icon?: string
  readonly namespaces: readonly NamespaceLevel[]
  readonly fields: readonly FieldSpec[]
  readonly secretSlots: readonly SecretSlotSpec[]
  readonly authoring: SqlAuthoringProfile
  readonly features: Readonly<Record<string, DeclaredFeature>>
  readonly defaultOptions?: JsonObject
}
export interface DriverManifest {
  readonly apiVersion: 3
  readonly id: DriverId
  readonly version: string
  readonly label: LocalizedText
  readonly products: readonly ProductManifest[]
}
/** One inline `<svg>` element and nothing active: the icon is rendered as data, never as code. */
export const iconSvgSchema = z.string().min(26).max(4096)
  .regex(/^\s*<svg[\s>][\s\S]*<\/svg>\s*$/, { message: 'icon must be a single inline <svg> element' })
  .refine((svg) => !/<script|\son[a-z]+\s*=|javascript:|<foreignObject|<iframe|<link\b/i.test(svg), { message: 'icon must not contain scripts, event handlers or foreign content' })

export const productManifestSchema = z.object({
  id: z.string().min(1), label: localizedTextSchema, description: localizedTextSchema.optional(),
  icon: iconSvgSchema.optional(),
  namespaces: z.array(namespaceLevelSchema), fields: z.array(fieldSpecSchema), secretSlots: z.array(secretSlotSchema),
  authoring: sqlAuthoringProfileSchema, features: z.record(z.string(), declaredFeatureSchema), defaultOptions: jsonObjectSchema.optional(),
}).strict() as unknown as z.ZodType<ProductManifest>
export const driverManifestSchema = z.object({
  apiVersion: z.literal(3), id: z.string().min(1), version: z.string().min(1),
  label: localizedTextSchema, products: z.array(productManifestSchema),
}).strict() as unknown as z.ZodType<DriverManifest>

/**
 * A product icon as a rounded badge in the product's brand colour carrying a short code: legible
 * at 16 px, consistent across packs, and free of trademarked artwork. DriverPacks call this from
 * their manifests; `ring` draws an inner outline to tell compatibility modes of one family apart.
 */
export function productBadgeIcon(code: string, color: string, options: { readonly ring?: boolean } = {}): string {
  if (!/^[A-Z0-9]{1,3}$/.test(code)) throw new Error(`product badge code must be 1-3 upper-case letters or digits: ${JSON.stringify(code)}`)
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error(`product badge colour must be a #rrggbb hex value: ${JSON.stringify(color)}`)
  const fontSize = code.length >= 3 ? 6.5 : code.length === 2 ? 8 : 10
  const ring = options.ring === true ? '<rect x="2.5" y="4" width="11" height="8" rx="1.8" fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="1"/>' : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="1" y="2.5" width="14" height="11" rx="3" fill="${color}"/>${ring}<text x="8" y="8" text-anchor="middle" dominant-baseline="central" font-family="system-ui,Segoe UI,sans-serif" font-size="${fontSize}" font-weight="700" fill="#fff" letter-spacing="-.2">${code}</text></svg>`
}

/** The only registry channel a DriverPack sees. Supplied by core as `ctx.dataCenterDrivers`. */
export interface DriverContribution {
  readonly manifest: DriverManifest
  /** Loads product-specific code lazily. Must not open a physical connection. */
  load(productId: string): Promise<unknown>
}

export interface DriverRegistrar {
  register(contribution: DriverContribution): Promise<() => Promise<void>>
}

/* -------------------------------------------------------------------------- */
/* Diagnostics, transactions and result sets                                  */
/* -------------------------------------------------------------------------- */

export type DiagnosticLevel = 'info' | 'notice' | 'warning'
/** A server message attached to a statement: PG NOTICE, MySQL warning, PL/SQL compiler warning. */
export interface Diagnostic { readonly level: DiagnosticLevel; readonly code?: string; readonly sqlState?: string; readonly message: string }
export const diagnosticSchema = z.object({
  level: z.enum(['info', 'notice', 'warning']), code: z.string().optional(), sqlState: z.string().optional(), message: z.string(),
})
export const diagnosticsSchema = z.array(diagnosticSchema)

export type IsolationLevel = 'read-uncommitted' | 'read-committed' | 'repeatable-read' | 'serializable' | 'snapshot'
export const isolationLevelSchema = z.enum(['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable', 'snapshot'])
export interface TransactionBeginOptions { readonly isolation?: IsolationLevel; readonly readOnly?: boolean; readonly immediate?: boolean }
/**
 * Server truth after a transaction command or user statement. There is deliberately no pair of
 * `open`/`aborted` booleans: when a transaction is gone, those booleans cannot say whether the
 * server committed it, rolled it back, or lost the connection at an unknowable point.
 */
export type TransactionDisposition =
  | 'committed'
  | 'implicit-commit'
  | 'rolled-back'
  | 'error-rollback'
  | 'unknown'
export type TransactionStatus =
  | { readonly state: 'none' }
  | {
      readonly state: 'open'
      readonly aborted: boolean
      readonly isolation?: IsolationLevel
      readonly readOnly?: boolean
    }
  | {
      readonly state: 'ended'
      readonly disposition: TransactionDisposition
      /** Required for `unknown`; explains why the driver cannot prove the outcome. */
      readonly reason?: string
    }
export const transactionStatusSchema: z.ZodType<TransactionStatus> = z.discriminatedUnion('state', [
  z.object({ state: z.literal('none') }).strict(),
  z.object({
    state: z.literal('open'), aborted: z.boolean(), isolation: isolationLevelSchema.optional(), readOnly: z.boolean().optional(),
  }).strict(),
  z.object({
    state: z.literal('ended'),
    disposition: z.enum(['committed', 'implicit-commit', 'rolled-back', 'error-rollback', 'unknown']),
    reason: z.string().optional(),
  }).strict().superRefine((value, context) => {
    if (value.disposition === 'unknown' && (value.reason === undefined || value.reason.trim() === '')) {
      context.addIssue({ code: 'custom', path: ['reason'], message: 'an unknown transaction outcome needs a reason' })
    }
  }),
]) as z.ZodType<TransactionStatus>
/** `limits` of `transaction.managed`. */
export interface TransactionLimits {
  readonly isolations: readonly IsolationLevel[]
  readonly savepoints: boolean
  readonly readOnlyBegin: boolean
}
export const transactionLimitsSchema = z.object({
  isolations: z.array(isolationLevelSchema), savepoints: z.boolean(), readOnlyBegin: z.boolean(),
}).strict()

export type ParamMode = 'in' | 'out' | 'inout'
export const paramModeSchema = z.enum(['in', 'out', 'inout'])

/**
 * One result of a statement. A read yields `rows` with a server command tag; a DML / DDL statement
 * yields `status` with the tag and `affectedRows` (matched rows; `changedRows` separately where the
 * product reports it).
 *
 * `hasMore` is a data fact and the only continuation switch: true means the server still has rows
 * the caller did not receive (the driver looked one row ahead or knows the cursor is not exhausted),
 * whether or not the request was `continuable`. Only a `continuable` request leaves an open cursor
 * on the continuation facet; a truncated non-continuable read still reports `hasMore: true` so the
 * core can label the result as cut.
 */
export type ResultSet =
  | {
    readonly kind: 'rows'
    readonly columns: readonly ColumnMetadata[]
    readonly rows: readonly (readonly CellValue[])[]
    /** true ⇒ rows remain on the server beyond this result. */
    readonly hasMore: boolean
    /** Server command tag: PG verbatim (`SELECT 3`, `ROLLBACK`); other products synthesise (`SELECT`, `INSERT`). */
    readonly commandTag: string
    readonly warnings: readonly Diagnostic[]
  }
  | {
    readonly kind: 'status'
    readonly commandTag: string
    readonly affectedRows: number
    readonly changedRows?: number
    readonly insertId?: string
    readonly warnings: readonly Diagnostic[]
  }
export const resultSetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('rows'), columns: z.array(columnMetadataSchema), rows: z.array(z.array(cellValueSchema)),
    hasMore: z.boolean(), commandTag: z.string(), warnings: diagnosticsSchema,
  }),
  z.object({
    kind: z.literal('status'), commandTag: z.string(), affectedRows: z.number().int().nonnegative(),
    changedRows: z.number().int().nonnegative().optional(), insertId: z.string().optional(), warnings: diagnosticsSchema,
  }),
])

/* -------------------------------------------------------------------------- */
/* Execution and result wire shapes                                           */
/* -------------------------------------------------------------------------- */

export interface ExecuteRequest {
  readonly sql: string
  readonly params?: readonly CellValue[]
  /** Same length as `params`; absent means all `in`. Only products declaring `query.execute` limits `paramModes` see other modes. */
  readonly paramModes?: readonly ParamMode[]
  readonly maxRows: number
  readonly fetchSize: number
  readonly offset: number
  /** Core asks for a continuable source only for the final statement of an autocommit run. */
  readonly continuable: boolean
  /** Bound of this one statement (JDBC setQueryTimeout); absent uses the session's `statementMs`. */
  readonly timeoutMs?: number
  /** Per-LOB byte limit; a longer value arrives truncated. Absent means no truncation. */
  readonly maxCellBytes?: number
  /** Byte budget for this page. Drivers stop materialising rows before crossing it. */
  readonly maxBytes?: number
  readonly signal: AbortSignal
}

/**
 * What one executed statement produced: at least one result (a read's rows, or the status of a DML /
 * DDL statement) and, for `CALL` / anonymous blocks, the OUT / INOUT parameters by position (`p1`,
 * `p2`…) or by the name the driver knows. Further result sets of a multi-result statement come
 * through `continuation.next()`.
 */
export interface StatementOutcome {
  readonly results: readonly ResultSet[]
  readonly outParams?: Readonly<Record<string, CellValue>>
}
export const statementOutcomeSchema: z.ZodType<StatementOutcome> = z.object({
  results: z.array(resultSetSchema).min(1), outParams: z.record(z.string(), cellValueSchema).optional(),
})

/**
 * Structural `limits` of every feature a manifest may declare. `validateManifest` refuses a
 * declaration whose limits do not match, so a feature's contract is readable from the manifest alone.
 * Features without an entry declare no limits.
 */
export const FEATURE_LIMITS_SCHEMAS: Readonly<Record<string, z.ZodType<JsonValue>>> = Object.freeze({
  'query.execute': z.object({ paramModes: z.array(paramModeSchema).optional() }).strict() as unknown as z.ZodType<JsonValue>,
  'query.cancel': z.object({ mode: z.enum(['protocol', 'destroy-session', 'interrupt']) }).strict() as unknown as z.ZodType<JsonValue>,
  'result.continue': z.object({ mode: z.enum(['cursor', 'offset']), nextResultSet: z.boolean().optional() }).strict() as unknown as z.ZodType<JsonValue>,
  'transaction.managed': transactionLimitsSchema as unknown as z.ZodType<JsonValue>,
  'session.kill': z.object({ modes: z.array(z.enum(['cancel', 'terminate'])).min(1) }).strict() as unknown as z.ZodType<JsonValue>,
  'session.list': z.object({}).strict() as unknown as z.ZodType<JsonValue>,
  'catalog.browse': z.object({ namespaces: z.boolean().optional() }).strict() as unknown as z.ZodType<JsonValue>,
  'catalog.ddl': z.object({}).strict() as unknown as z.ZodType<JsonValue>,
  'catalog.routines': z.object({ kinds: z.array(routineKindSchema).optional() }).strict() as unknown as z.ZodType<JsonValue>,
  'catalog.search': z.object({}).strict() as unknown as z.ZodType<JsonValue>,
  'data.edit': z.object({ batchInsert: z.boolean().optional(), rowidAliases: z.array(z.string().min(1)).optional() }).strict() as unknown as z.ZodType<JsonValue>,
  'planner.estimated': z.object({ params: z.boolean().optional() }).strict() as unknown as z.ZodType<JsonValue>,
  'planner.analyze': z.object({ params: z.boolean().optional() }).strict() as unknown as z.ZodType<JsonValue>,
})

/** Features every product of every DriverPack must declare available (the workbench cannot run without them). */
export const REQUIRED_FEATURE_IDS: readonly string[] = Object.freeze(['query.execute', 'query.cancel', 'transaction.managed'])

export interface ContinueRequest {
  readonly maxRows: number
  readonly fetchSize: number
  readonly maxCellBytes?: number
  /** Byte budget for this page; every driver stops when the next row would cross it. */
  readonly maxBytes?: number
  /** Request-level continuation deadline. A driver may tighten an existing statement deadline, never extend it. */
  readonly timeoutMs?: number
  readonly signal: AbortSignal
}
export interface RowsChunk {
  readonly rows: readonly (readonly CellValue[])[]
  readonly hasMore: boolean
  readonly warnings: readonly Diagnostic[]
}
export const rowsChunkSchema: z.ZodType<RowsChunk> = z.object({ rows: z.array(z.array(cellValueSchema)), hasMore: z.boolean(), warnings: diagnosticsSchema })

export interface ConnectionIssue { readonly path: string; readonly message: string; readonly code?: string }

// The error vocabulary lives in a zod-free module so `./cells` (browser-safe) can raise DriverFaults.
import { DECIMAL_TEXT_PATTERN, DRIVER_ERROR_KINDS } from './kinds.ts'
export { DRIVER_ERROR_KINDS, type DriverError, type DriverErrorKind, type DriverErrorDetails } from './kinds.ts'
export const driverErrorSchema = z.object({
  kind: z.enum(DRIVER_ERROR_KINDS), driverCode: z.string().optional(), sqlState: z.string().optional(),
  message: z.string(), retryable: z.boolean(), featureId: z.string().optional(),
  details: z.object({
    constraint: z.string().optional(), table: z.string().optional(), column: z.string().optional(),
    hint: z.string().optional(), position: z.number().int().positive().optional(),
  }).optional(),
})

export type ScanResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

/** Structural scan result helper for places that do not want a zod dependency. */
export function scan<T>(schema: z.ZodType<T>, value: unknown): ScanResult<T> {
  const result = schema.safeParse(value)
  if (result.success) return { ok: true, value: result.data }
  return { ok: false, error: result.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ') }
}

/** JDBC driver contracts (src/jdbc.ts): the driver-jdbc bundle implements JdbcProvider, the core Host consumes it. */
export type * from './jdbc.ts'
