/**
 * Serialisable public contracts of dsh-data-center's Driver SDK (apiVersion 2).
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
})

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

export type CellValue =
  | { readonly kind: 'null' }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'int64'; readonly value: string }
  | { readonly kind: 'decimal'; readonly value: string; readonly scale?: number }
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'bytes'; readonly base64: string; readonly length: number }
  | { readonly kind: 'temporal'; readonly subtype: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval'; readonly value: string; readonly precision?: number }
  | { readonly kind: 'json'; readonly value: JsonValue }
  | { readonly kind: 'array'; readonly elementType?: string; readonly value: readonly CellValue[] }
  | { readonly kind: 'opaque'; readonly typeName: string; readonly display: string }

const nullCellSchema = z.object({ kind: z.literal('null') })
const boolCellSchema = z.object({ kind: z.literal('bool'), value: z.boolean() })
const numberCellSchema = z.object({ kind: z.literal('number'), value: z.number().finite() })
const int64CellSchema = z.object({ kind: z.literal('int64'), value: z.string().regex(/^-?\d+$/) })
const decimalCellSchema = z.object({ kind: z.literal('decimal'), value: z.string().regex(/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/), scale: z.number().int().nonnegative().optional() })
const textCellSchema = z.object({ kind: z.literal('text'), value: z.string() })
const bytesCellSchema = z.object({ kind: z.literal('bytes'), base64: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/), length: z.number().int().nonnegative() })
const temporalCellSchema = z.object({
  kind: z.literal('temporal'),
  subtype: z.enum(['date', 'time', 'timestamp', 'timestamptz', 'interval']),
  value: z.string(), precision: z.number().int().min(0).max(9).optional(),
})
const jsonCellSchema: z.ZodType<{ kind: 'json'; value: JsonValue }> = z.object({ kind: z.literal('json'), value: jsonValueSchema })
const arrayCellSchema: z.ZodType<{ kind: 'array'; elementType?: string; value: readonly CellValue[] }> = z.lazy(() => z.object({
  kind: z.literal('array'), elementType: z.string().optional(), value: z.array(cellValueSchema),
}))
const opaqueCellSchema = z.object({ kind: z.literal('opaque'), typeName: z.string(), display: z.string() })

export const cellValueSchema: z.ZodType<CellValue> = z.lazy(() => z.union([
  nullCellSchema, boolCellSchema, numberCellSchema, int64CellSchema, decimalCellSchema, textCellSchema,
  bytesCellSchema, temporalCellSchema, jsonCellSchema, arrayCellSchema, opaqueCellSchema,
]))

/* -------------------------------------------------------------------------- */
/* Column metadata, objects and plans                                         */
/* -------------------------------------------------------------------------- */

export interface ColumnMetadata {
  readonly name: string
  readonly ordinal: number
  readonly nativeType: string
  readonly logicalType: LogicalType
  readonly nullable: boolean
  readonly editable: boolean
  readonly generated: boolean
  readonly identity: boolean
}
export const columnMetadataSchema: z.ZodType<ColumnMetadata> = z.object({
  name: z.string(), ordinal: z.number().int().nonnegative(), nativeType: z.string(),
  logicalType: z.enum(['bool', 'integer', 'number', 'decimal', 'text', 'bytes', 'date', 'time', 'timestamp', 'timestamptz', 'interval', 'json', 'array', 'unknown']),
  nullable: z.boolean(), editable: z.boolean(), generated: z.boolean(), identity: z.boolean(),
})

export type ObjectKind = 'table' | 'view' | 'materialized-view' | 'procedure' | 'function' | 'other'
export interface ObjectRef {
  readonly namespace: readonly string[]
  readonly name: string
  readonly kind?: ObjectKind
}
export const objectRefSchema = z.object({
  namespace: z.array(z.string()), name: z.string().min(1), kind: z.enum(['table', 'view', 'materialized-view', 'procedure', 'function', 'other']).optional(),
}) as z.ZodType<ObjectRef>

export interface NamespaceInfo { readonly name: string; readonly isDefault?: boolean }
export interface ObjectInfo {
  readonly name: string
  readonly kind: ObjectKind
  readonly schema?: string
  /** Table/view comment when the product reports one (MySQL/Oracle/PG). */
  readonly comment?: string
  /** Planner/statistics row estimate when the product exposes one (never an exact count). */
  readonly rowsEstimate?: number
}
export const namespaceInfoSchema: z.ZodType<NamespaceInfo> = z.object({ name: z.string(), isDefault: z.boolean().optional() })
export const objectInfoSchema: z.ZodType<ObjectInfo> = z.object({
  name: z.string(), kind: z.string(), schema: z.string().optional(),
  comment: z.string().optional(), rowsEstimate: z.number().nonnegative().optional(),
}) as z.ZodType<ObjectInfo>

export interface KeyInfo { readonly name: string; readonly columns: readonly string[] }
export interface ForeignKeyInfo extends KeyInfo {
  readonly references: { readonly namespace: readonly string[]; readonly table: string; readonly columns: readonly string[] }
}
export const foreignKeyInfoSchema: z.ZodType<ForeignKeyInfo> = z.object({
  name: z.string(), columns: z.array(z.string()),
  references: z.object({ namespace: z.array(z.string()), table: z.string(), columns: z.array(z.string()) }),
})
export interface IndexInfo {
  readonly name: string
  readonly kind: 'primary' | 'unique' | 'nonUnique' | 'fulltext' | 'spatial'
  readonly columns: readonly string[]
  readonly partial?: boolean
  readonly method?: string
}
export const indexInfoSchema: z.ZodType<IndexInfo> = z.object({
  name: z.string(), kind: z.enum(['primary', 'unique', 'nonUnique', 'fulltext', 'spatial']),
  columns: z.array(z.string()), partial: z.boolean().optional(), method: z.string().optional(),
})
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

export interface ObjectDescription {
  readonly ref: ObjectRef
  readonly kind: ObjectKind
  readonly columns: readonly ColumnMetadata[]
  readonly indexes: readonly IndexInfo[]
  readonly foreignKeys: readonly ForeignKeyInfo[]
  readonly rowIdentity: RowIdentity
  /** Keys the owner may choose when there is no primary key / trusted rowid. */
  readonly rowIdentityCandidates?: readonly UniqueKeyCandidate[]
  readonly comment?: string
}
const indexInfoWireSchema = z.object({
  name: z.string(), kind: z.string() as z.ZodType<IndexInfo['kind']>, columns: z.array(z.string()),
  partial: z.boolean().optional(), method: z.string().optional(),
})
export const objectDescriptionSchema: z.ZodType<ObjectDescription> = z.object({
  ref: objectRefSchema, kind: z.string() as z.ZodType<ObjectKind>, columns: z.array(columnMetadataSchema),
  indexes: z.array(indexInfoWireSchema),
  foreignKeys: z.array(foreignKeyInfoSchema) as z.ZodType<readonly ForeignKeyInfo[]>,
  rowIdentity: rowIdentitySchema, rowIdentityCandidates: z.array(uniqueKeyCandidateSchema).optional(), comment: z.string().optional(),
}) as z.ZodType<ObjectDescription>

export interface RoutineInfo { readonly namespace: readonly string[]; readonly name: string; readonly kind: 'procedure' | 'function'; readonly signature?: string }
export interface RoutineSource { readonly ref: ObjectRef; readonly source: string }
export const routineInfoSchema: z.ZodType<RoutineInfo> = z.object({
  namespace: z.array(z.string()), name: z.string(), kind: z.enum(['procedure', 'function']), signature: z.string().optional(),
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
}
export const serverSessionSchema: z.ZodType<ServerSession> = z.object({
  id: z.union([z.string(), z.number()]), user: z.string().optional(), host: z.string().optional(),
  namespace: z.string().nullable().optional(), command: z.string().optional(), state: z.string().nullable().optional(),
  elapsedSeconds: z.number().optional(), statement: z.string().nullable().optional(), self: z.boolean().optional(),
})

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

export type StatementCategory =
  | 'read' | 'insert' | 'update' | 'delete' | 'create' | 'alter' | 'drop' | 'grant' | 'call'
  | 'maintain' | 'transaction' | 'explain' | 'unknown'

/** How a product spells literal values in generated SQL (INSERT export, previews). Pure data for the Client. */
export interface SqlLiteralProfile {
  readonly booleanLiteral: 'keywords' | 'integers'
  readonly bytesLiteral:
    | { readonly kind: 'hex-string' }                            // X'abcd' — standard SQL, MySQL, SQLite
    | { readonly kind: 'backslash-hex'; readonly cast?: string } // '\xabcd'::bytea — PostgreSQL
    | { readonly kind: 'function'; readonly name: string }       // HEXTORAW('abcd') — Oracle
  readonly arrayLiteral: 'json-text' | 'brace-list'              // '[1,2]' — '{1,2}'
}

export interface SqlAuthoringProfile {
  readonly version: 1
  readonly editorLanguageId: string
  readonly identifierQuote: '"' | '`'
  readonly stringQuote: "'"
  readonly stringEscape: 'standard' | 'backslash'
  readonly lineComments: readonly string[]
  readonly blockComments: readonly { readonly start: string; readonly end: string }[]
  readonly supportsDollarQuote: boolean
  readonly batchSeparator?: string
  /** Oracle `q'[…]'` literals: the body may contain quotes and semicolons. */
  readonly supportsQQuote?: boolean
  /** `BEGIN … END` / `DECLARE … BEGIN … END` at statement start is one PL/SQL block, never split at an inner `;`. */
  readonly anonymousBlock?: boolean
  /**
   * Words after `CREATE` that make the statement a routine body (`CREATE PROCEDURE … BEGIN … END`): the
   * body's inner `;` never ends the statement. Bodies written inside dollar quotes need no entry.
   */
  readonly routineObjectKeywords?: readonly string[]
  /** Lexical classification facts. Policy and risk decisions stay in core. */
  readonly statementCategories: Readonly<Record<string, StatementCategory>>
  /** Extra words for syntax highlight, upper-case. */
  readonly keywords: readonly string[]
  readonly literals: SqlLiteralProfile
}
export const sqlAuthoringProfileSchema: z.ZodType<SqlAuthoringProfile> = z.object({
  version: z.literal(1), editorLanguageId: z.string().min(1),
  identifierQuote: z.enum(['"', '`']), stringQuote: z.literal("'"), stringEscape: z.enum(['standard', 'backslash']),
  lineComments: z.array(z.string()), blockComments: z.array(z.object({ start: z.string(), end: z.string() })),
  supportsDollarQuote: z.boolean(), batchSeparator: z.string().optional(),
  supportsQQuote: z.boolean().optional(), anonymousBlock: z.boolean().optional(), routineObjectKeywords: z.array(z.string().min(1)).optional(),
  statementCategories: z.record(z.string(), z.enum(['read', 'insert', 'update', 'delete', 'create', 'alter', 'drop', 'grant', 'call', 'maintain', 'transaction', 'explain', 'unknown'])),
  keywords: z.array(z.string()),
  literals: z.object({
    booleanLiteral: z.enum(['keywords', 'integers']),
    bytesLiteral: z.union([
      z.object({ kind: z.literal('hex-string') }),
      z.object({ kind: z.literal('backslash-hex'), cast: z.string().optional() }),
      z.object({ kind: z.literal('function'), name: z.string().min(1) }),
    ]),
    arrayLiteral: z.enum(['json-text', 'brace-list']),
  }),
})

export type FieldKind = 'text' | 'integer' | 'boolean' | 'enum' | 'path' | 'url' | 'keyValue'
/** Semantic hint for generic display (connection summaries, @mentions); never a authorisation or routing input. */
export type FieldRole = 'host' | 'port' | 'user' | 'database' | 'service' | 'path'
export interface FieldOption { readonly value: string; readonly label: LocalizedText }
export interface FieldSpec {
  readonly key: string
  readonly label: LocalizedText
  readonly kind: FieldKind
  readonly role?: FieldRole
  readonly required?: boolean
  readonly default?: JsonValue
  readonly options?: readonly FieldOption[]
  readonly min?: number
  readonly max?: number
  readonly pattern?: string
  readonly placeholder?: string
  readonly help?: LocalizedText
  readonly section?: LocalizedText
  readonly visibleWhen?: { readonly field: string; readonly equals: JsonValue }
}
export const fieldSpecSchema: z.ZodType<FieldSpec> = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9]*$/), label: localizedTextSchema, kind: z.enum(['text', 'integer', 'boolean', 'enum', 'path', 'url', 'keyValue']),
  role: z.enum(['host', 'port', 'user', 'database', 'service', 'path']).optional(),
  required: z.boolean().optional(), default: jsonValueSchema.optional(),
  options: z.array(z.object({ value: z.string(), label: localizedTextSchema })).optional(),
  min: z.number().optional(), max: z.number().optional(), pattern: z.string().optional(),
  placeholder: z.string().optional(), help: localizedTextSchema.optional(), section: localizedTextSchema.optional(),
  visibleWhen: z.object({ field: z.string(), equals: jsonValueSchema }).optional(),
}) as z.ZodType<FieldSpec>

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
export const namespaceLevelSchema: z.ZodType<NamespaceLevel> = z.object({ key: z.string(), label: localizedTextSchema, required: z.boolean().optional() })
export const secretSlotSchema: z.ZodType<SecretSlotSpec> = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9]*$/), label: localizedTextSchema, required: z.boolean(), multiline: z.boolean().optional(),
})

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
  readonly apiVersion: 2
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
}) as unknown as z.ZodType<ProductManifest>
export const driverManifestSchema = z.object({
  apiVersion: z.literal(2), id: z.string().min(1), version: z.string().min(1),
  label: localizedTextSchema, products: z.array(productManifestSchema),
}) as unknown as z.ZodType<DriverManifest>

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
/* Execution and result wire shapes                                           */
/* -------------------------------------------------------------------------- */

export interface ExecuteRequest {
  readonly sql: string
  readonly params?: readonly CellValue[]
  readonly maxRows: number
  readonly fetchSize: number
  readonly offset: number
  /** Core asks for a continuable source only for the final statement of an autocommit run. */
  readonly continuable: boolean
  readonly signal: AbortSignal
}

export interface StatementOutcome {
  readonly columns: readonly ColumnMetadata[]
  readonly rows: readonly (readonly CellValue[])[]
  readonly affectedRows?: number
  readonly insertId?: string
  readonly hasMore: boolean
  /** True when the session's continuation facet now owns a cursor for this statement. */
  readonly continuation: boolean
}
export const statementOutcomeSchema: z.ZodType<StatementOutcome> = z.object({
  columns: z.array(columnMetadataSchema), rows: z.array(z.array(cellValueSchema)),
  affectedRows: z.number().optional(), insertId: z.string().optional(), hasMore: z.boolean(), continuation: z.boolean(),
})

export interface ContinueRequest {
  readonly maxRows: number
  readonly fetchSize: number
  readonly signal: AbortSignal
}
export interface RowsChunk {
  readonly rows: readonly (readonly CellValue[])[]
  readonly hasMore: boolean
}
export const rowsChunkSchema: z.ZodType<RowsChunk> = z.object({ rows: z.array(z.array(cellValueSchema)), hasMore: z.boolean() })

export interface ConnectionIssue { readonly path: string; readonly message: string; readonly code?: string }

// The error vocabulary lives in a zod-free module so `./cells` (browser-safe) can raise DriverFaults.
import { DRIVER_ERROR_KINDS } from './kinds.ts'
export { DRIVER_ERROR_KINDS, type DriverError, type DriverErrorKind } from './kinds.ts'
export const driverErrorSchema = z.object({
  kind: z.enum(DRIVER_ERROR_KINDS), driverCode: z.string().optional(), sqlState: z.string().optional(),
  message: z.string(), retryable: z.boolean(), featureId: z.string().optional(),
})

export type ScanResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

/** Structural scan result helper for places that do not want a zod dependency. */
export function scan<T>(schema: z.ZodType<T>, value: unknown): ScanResult<T> {
  const result = schema.safeParse(value)
  if (result.success) return { ok: true, value: result.data }
  return { ok: false, error: result.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ') }
}
