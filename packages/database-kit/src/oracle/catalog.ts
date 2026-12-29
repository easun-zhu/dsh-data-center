/** Oracle dictionary, object and session facets independent of node-oracledb. */
import type {
  CatalogFacet, CatalogObjectsOptions, CatalogRoutinesOptions, CheckConstraintInfo, ColumnMetadata,
  JsonObject, ObjectDescription, ObjectInfo, ObjectKind, ObjectRef, PartitionInfo, RoutineInfo, RoutineKind, RoutineSource, ServerSession,
  SessionAdminFacet, SessionKillOptions, TriggerSummary,
} from '@dsh-data-center/driver-sdk/runtime'
import type { ForeignKeyInfo, IndexColumn, IndexInfo, NamespaceInfo } from '@dsh-data-center/driver-sdk/wire'
import { columnsOf, deriveRowIdentity, groupRows, quoteIdentifier as quoteWith } from '@dsh-data-center/driver-sdk/runtime'
import { performanceViewName, type OracleProfile } from './profile.ts'
import { fault, featureFault, isUnknownIdentifierError, notFoundFault, rememberConstraintTable } from './errors.ts'
import { logicalTypeForNativeType } from './values.ts'

export type OracleRow = Record<string, unknown>
export type OracleQuery = (sql: string, binds?: readonly unknown[], signal?: AbortSignal, maxRows?: number) => Promise<OracleRow[]>

export interface OracleQueryContext {
  readonly profile: OracleProfile
  /** Schema unqualified names resolve to; `setNamespace` moves it. */
  defaultSchema: string
  readonly selfSid?: number
  readonly query: OracleQuery
}

// Static dictionary views and DBMS packages live under SYS. Every query below prefixes `sys.`
// explicitly so CURRENT_SCHEMA switching to a business schema (for example GAPS) never changes
// their resolution. Dynamic `v$*` names depend on the product profile: native Oracle exposes them
// through public synonyms over SYS.V_$* views, while OceanBase Oracle keeps the compatibility
// views under SYS and resolves a bare name against CURRENT_SCHEMA (`GAPS.V$SESSION`).

/** Servers that do not expose ORACLE_MAINTAINED (or reject the column) are filtered against this conservative list. */
const OB_MAINTAINED_SCHEMAS = [
  'SYS', 'SYSTEM', 'ORAAUDITOR', 'LBACSYS', 'MDSYS', 'DBSNMP', 'OUTLN', 'AUDSYS', 'WMSYS', 'XDB', 'CTXSYS', 'ORDSYS',
  'ORDPLUGINS', 'ORDINTER', 'ORDDATA', 'OLAPSYS', 'EXFSYS', 'APPQOSSYS', 'DVSYS', 'DVFSYS', 'GSMCATUSER', 'GSMUSER',
  'OJVMSYS', 'DBSFWUSER', 'REMOTE_SCHEDULER_AGENT', 'SI_INFORMTN_SCHEMA', 'ANONYMOUS', 'DIP', 'ORACLE_OCM',
] as const
const KNOWN_MAINTAINED_SET = new Set<string>(OB_MAINTAINED_SCHEMAS)

/** Object types `objects()` lists besides routines (which `routines()` lists). */
const LISTED_TYPES = "('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'SEQUENCE', 'TRIGGER', 'TYPE', 'SYNONYM')"
/** The same list plus the routine objects, for `search()`. */
const SEARCHABLE_TYPES = "('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'SEQUENCE', 'TRIGGER', 'TYPE', 'SYNONYM', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY')"
/** A synonym chain is followed this many levels before the driver gives up (a cycle or a broken link). */
export const SYNONYM_CHAIN_LIMIT = 5
/** The pseudo-column exposed as the row identity of a heap table without a primary key. */
export const ROWID_COLUMN = 'ROWID'

export function rowValue(row: OracleRow, name: string): unknown {
  if (name in row) return row[name]
  const upper = name.toUpperCase()
  if (upper in row) return row[upper]
  const lower = name.toLowerCase()
  return row[lower]
}

function textOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const text = String(value)
  return text === '' ? undefined : text
}

function countOf(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

/** `Y` / `YES` (ALL_TAB_COLS spells virtual / identity / hidden flags `YES` / `NO`, ALL_SEQUENCES `Y` / `N`). */
function flagOf(value: unknown): boolean { return /^(?:Y|YES|TRUE)$/i.test(String(value ?? '').trim()) }

function ownerOf(namespace: readonly string[], ctx: OracleQueryContext): string {
  if (namespace.length > 1) throw fault('protocol', 'DC-NAMESPACE-LEVELS', 'Oracle objects use a single schema namespace level.')
  const owner = (namespace[0] ?? '').trim() || ctx.defaultSchema
  if (owner === '') throw fault('protocol', 'DC-NAMESPACE-MISSING', 'A schema name is required.')
  return owner
}

/** Whether a listing filter (`options.kinds`) admits this kind; an absent filter admits everything. */
function admitted(options: { readonly kinds?: readonly string[] }, kind: string): boolean {
  return options.kinds === undefined || (options.kinds as readonly string[]).includes(kind)
}

/**
 * Runs `full`; when the product's dictionary lacks one of its columns (ORA-00904 / 00942 — the
 * rule `isUnknownIdentifierError` names), runs `basic` instead. Nothing else is retried.
 */
async function queryWithFallback(ctx: OracleQueryContext, full: string, basic: string, binds: readonly unknown[], signal?: AbortSignal, maxRows = 0): Promise<OracleRow[]> {
  try {
    return await ctx.query(full, binds, signal, maxRows)
  } catch (error) {
    if (!isUnknownIdentifierError(error)) throw error
    return await ctx.query(basic, binds, signal, maxRows)
  }
}

export function kindOfObjectType(objectType: unknown): ObjectKind {
  switch (String(objectType ?? '').toUpperCase()) {
    case 'TABLE': return 'table'
    case 'VIEW': return 'view'
    case 'MATERIALIZED VIEW': return 'materialized-view'
    case 'SEQUENCE': return 'sequence'
    case 'TRIGGER': return 'trigger'
    case 'TYPE': return 'type'
    case 'SYNONYM': return 'synonym'
    case 'PACKAGE': return 'package'
    case 'PACKAGE BODY': return 'package-body'
    case 'PROCEDURE': return 'procedure'
    case 'FUNCTION': return 'function'
    default: return 'other'
  }
}

/** `NUMBER(10,2)`, `VARCHAR2(100)`, `TIMESTAMP(6)`… as Oracle's dictionary spells it. */
export function oracleTypeName(row: OracleRow): string {
  const type = String(rowValue(row, 'DATA_TYPE') ?? '').toUpperCase()
  const length = countOf(rowValue(row, 'DATA_LENGTH'))
  const precision = countOf(rowValue(row, 'DATA_PRECISION'))
  const scale = countOf(rowValue(row, 'DATA_SCALE'))
  const charLength = countOf(rowValue(row, 'CHAR_LENGTH'))
  if (type === 'NUMBER') return precision === undefined || precision === 0 ? type : scale === 0 ? `${type}(${precision})` : `${type}(${precision},${scale ?? 0})`
  if (type === 'FLOAT') return precision === undefined ? type : `${type}(${precision})`
  if (type === 'VARCHAR2' || type === 'CHAR' || type === 'NVARCHAR2' || type === 'NCHAR') return charLength === undefined || charLength === 0 ? type : `${type}(${charLength})`
  if (type === 'RAW') return length === undefined ? type : `${type}(${length})`
  if (type.startsWith('TIMESTAMP') && !type.includes('(') && scale !== undefined) return type.replace('TIMESTAMP', `TIMESTAMP(${scale})`)
  return type
}

/** Declared bounds: NUMBER(p,s) → precision / scale; character and RAW types → length; TIMESTAMP(n) → precision. */
export function columnBounds(row: OracleRow): Pick<ColumnMetadata, 'precision' | 'scale' | 'length'> {
  const type = String(rowValue(row, 'DATA_TYPE') ?? '').toUpperCase()
  const precision = countOf(rowValue(row, 'DATA_PRECISION'))
  const scale = countOf(rowValue(row, 'DATA_SCALE'))
  const length = countOf(rowValue(row, 'DATA_LENGTH'))
  const charLength = countOf(rowValue(row, 'CHAR_LENGTH'))
  if (type === 'NUMBER' || type === 'FLOAT') {
    if (precision === undefined || precision === 0) return {}
    return { precision, ...(type === 'NUMBER' && scale !== undefined ? { scale } : {}) }
  }
  if (/^(?:VARCHAR2|NVARCHAR2|CHAR|NCHAR)$/.test(type)) return charLength === undefined ? (length === undefined ? {} : { length }) : { length: charLength }
  if (type === 'RAW') return length === undefined ? {} : { length }
  if (type.startsWith('TIMESTAMP')) return scale === undefined || scale < 0 || scale > 9 ? {} : { precision: scale }
  return {}
}

/** `ALL_TAB_COLS` row → column; identity columns get no default (their sequence is internal), virtual ones are not editable. */
export function columnFromDictionary(row: OracleRow, ordinal: number): ColumnMetadata {
  const nativeType = oracleTypeName(row)
  const virtual = flagOf(rowValue(row, 'VIRTUAL_COLUMN'))
  const identity = flagOf(rowValue(row, 'IDENTITY_COLUMN'))
  const comment = textOf(rowValue(row, 'COMMENTS'))
  const rawDefault = textOf(rowValue(row, 'DATA_DEFAULT'))
  const defaultValue = identity || rawDefault === undefined ? undefined : rawDefault.replace(/\s+$/, '')
  return {
    name: String(rowValue(row, 'COLUMN_NAME')),
    ordinal,
    nativeType,
    logicalType: logicalTypeForNativeType(nativeType),
    nullable: String(rowValue(row, 'NULLABLE') ?? '').toUpperCase() === 'Y',
    editable: !virtual && !identity,
    generated: virtual,
    identity,
    ...columnBounds(row),
    ...(defaultValue === undefined ? {} : { defaultValue }),
    ...(comment === undefined ? {} : { comment }),
  }
}

/** The ROWID pseudo-column as the editor sees it: a locator, never written. */
export function rowidColumn(ordinal: number): ColumnMetadata {
  return { name: ROWID_COLUMN, ordinal, nativeType: 'ROWID', logicalType: 'text', nullable: false, editable: false, generated: true, identity: false }
}

/** `ALL_IND_COLUMNS.DESCEND` → the index column's sort direction; absent when the server reports none. */
function directionOf(value: unknown): IndexColumn['direction'] | undefined {
  switch (String(value ?? '').toUpperCase()) {
    case 'ASC': return 'asc'
    case 'DESC': return 'desc'
    case 'NONE': return 'none'
    default: return undefined
  }
}

/**
 * Folds `ALL_INDEXES` + `ALL_IND_COLUMNS` rows (one per index column) into indexes. An index whose
 * `BACKING` column names a P / U constraint is that constraint's index; otherwise the primary key is
 * the unique index on exactly the primary-key columns. Indexes owned by a constraint the user cannot
 * see (`INDEX_TYPE` not reported) still keep their columns.
 */
export function foldIndexes(rows: readonly OracleRow[], primaryKeyColumns: readonly string[]): IndexInfo[] {
  const folded: { name: string; unique: boolean; type: string; backing: string; columns: IndexColumn[] }[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(rowValue(row, 'INDEX_NAME')))) {
    const columns: IndexColumn[] = []
    parts.forEach((row, index) => {
      const column = textOf(rowValue(row, 'COLUMN_NAME'))
      if (column === undefined) return
      const position = countOf(rowValue(row, 'COLUMN_POSITION')) ?? index + 1
      const direction = directionOf(rowValue(row, 'DESCEND'))
      columns.push({ name: column, position, ...(direction === undefined ? {} : { direction }) })
    })
    const first = parts[0] ?? {}
    folded.push({
      name,
      unique: String(rowValue(first, 'UNIQUENESS') ?? '').toUpperCase() === 'UNIQUE' || String(rowValue(first, 'BACKING') ?? '').toUpperCase() === 'U',
      type: String(rowValue(first, 'INDEX_TYPE') ?? ''),
      backing: String(rowValue(first, 'BACKING') ?? '').toUpperCase(),
      columns,
    })
  }
  const rank: Record<IndexInfo['kind'], number> = { primary: 0, unique: 1, nonUnique: 2, fulltext: 3, spatial: 4 }
  return folded.map((index) => {
    const names = columnsOf(index)
    const isPrimary = index.backing === 'P' || (index.backing === '' && index.unique && primaryKeyColumns.length > 0
      && primaryKeyColumns.every((name, position) => names[position] === name))
    const upperType = index.type.toUpperCase()
    const kind: IndexInfo['kind'] = isPrimary ? 'primary'
      : /SPATIAL/.test(upperType) ? 'spatial'
        : /TEXT|FULLTEXT/.test(upperType) ? 'fulltext'
          : index.unique ? 'unique' : 'nonUnique'
    return {
      name: index.name, kind, columns: index.columns, method: index.type || 'BTREE',
      ...(/FUNCTION-BASED/i.test(index.type) ? { partial: true } : {}),
    }
  }).sort((left, right) => rank[left.kind] - rank[right.kind] || left.name.localeCompare(right.name))
}

/** `ALL_CONSTRAINTS` rows of R constraints joined with their columns: one foreign key per constraint, with its delete rule. */
export function foldForeignKeys(rows: readonly OracleRow[]): ForeignKeyInfo[] {
  const keys: ForeignKeyInfo[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(rowValue(row, 'CONSTRAINT_NAME')))) {
    const first = parts[0] ?? {}
    const rule = textOf(rowValue(first, 'DELETE_RULE'))?.toUpperCase()
    keys.push({
      name, columns: parts.flatMap((row) => textOf(rowValue(row, 'COLUMN_NAME')) ?? []),
      references: {
        namespace: [String(rowValue(first, 'REF_OWNER') ?? '')], table: String(rowValue(first, 'REF_TABLE') ?? ''),
        columns: parts.flatMap((row) => textOf(rowValue(row, 'REF_COLUMN')) ?? []),
      },
      ...(rule === undefined || rule === 'NO ACTION' ? {} : { onDelete: rule }),
    })
  }
  return keys
}

/** Table-level CHECK constraints: NOT NULL conditions (also type C) are already in `nullable` and are skipped. */
export function foldChecks(rows: readonly OracleRow[]): CheckConstraintInfo[] {
  const checks: CheckConstraintInfo[] = []
  for (const row of rows) {
    const expression = textOf(rowValue(row, 'SEARCH_CONDITION_VC')) ?? textOf(rowValue(row, 'SEARCH_CONDITION'))
    if (expression === undefined || /^(?:"(?:""|[^"])+"|[A-Za-z_][\w$#]*)\s+IS\s+NOT\s+NULL$/i.test(expression.trim())) continue
    checks.push({ name: String(rowValue(row, 'CONSTRAINT_NAME')), expression })
  }
  return checks
}

/** `BEFORE EACH ROW` / `AFTER STATEMENT` / `INSTEAD OF EACH ROW` → the timing word; `INSERT OR UPDATE` → `INSERT, UPDATE`. */
export function triggerTiming(triggerType: unknown): string {
  return String(triggerType ?? '').replace(/\s+(?:EACH ROW|STATEMENT)\s*$/i, '').trim().toUpperCase()
}
export function triggerEvent(triggeringEvent: unknown): string {
  return String(triggeringEvent ?? '').split(/\s+OR\s+/i).map((event) => event.trim()).filter((event) => event !== '').join(', ').toUpperCase()
}

export function foldTriggers(rows: readonly OracleRow[]): TriggerSummary[] {
  return rows.map((row) => ({ name: String(rowValue(row, 'TRIGGER_NAME')), timing: triggerTiming(rowValue(row, 'TRIGGER_TYPE')), event: triggerEvent(rowValue(row, 'TRIGGERING_EVENT')) }))
}

/** `ALL_PART_TABLES` + `ALL_PART_KEY_COLUMNS` rows → `{ strategy, key }` (`RANGE`, `RANGE/HASH`, key `CREATED` or `A, B`). */
export function foldPartition(table: OracleRow | undefined, keys: readonly OracleRow[]): PartitionInfo | undefined {
  if (table === undefined) return undefined
  const strategy = String(rowValue(table, 'PARTITIONING_TYPE') ?? '').toUpperCase()
  const sub = String(rowValue(table, 'SUBPARTITIONING_TYPE') ?? '').toUpperCase()
  const key = keys.flatMap((row) => textOf(rowValue(row, 'COLUMN_NAME')) ?? []).join(', ')
  if (strategy === '') return undefined
  return { strategy: sub === '' || sub === 'NONE' ? strategy : `${strategy}/${sub}`, ...(key === '' ? {} : { key }) }
}

async function objectType(ctx: OracleQueryContext, owner: string, name: string, signal?: AbortSignal): Promise<string | undefined> {
  const rows = await ctx.query(
    'SELECT object_type FROM sys.all_objects WHERE owner = :1 AND object_name = :2 '
    // Oracle stores a materialized view as both TABLE and MATERIALIZED VIEW in ALL_OBJECTS. The
    // more specific type must win for describe()/ddl(), or an MV is reported (and dumped) as a table.
    + "ORDER BY CASE object_type WHEN 'MATERIALIZED VIEW' THEN 0 WHEN 'TABLE' THEN 1 WHEN 'VIEW' THEN 2 "
    + "WHEN 'SEQUENCE' THEN 3 WHEN 'TYPE' THEN 4 WHEN 'TRIGGER' THEN 5 WHEN 'FUNCTION' THEN 6 WHEN 'PROCEDURE' THEN 7 WHEN 'PACKAGE' THEN 8 WHEN 'PACKAGE BODY' THEN 9 ELSE 9 END",
    [owner, name], signal,
  )
  return textOf(rowValue(rows[0] ?? {}, 'OBJECT_TYPE'))
}

/** The owner and type of every `ALL_OBJECTS` entry named `name` (a package and its body, a type and its body). */
async function objectTypes(ctx: OracleQueryContext, owner: string, name: string, signal?: AbortSignal): Promise<string[]> {
  const rows = await ctx.query('SELECT object_type FROM sys.all_objects WHERE owner = :1 AND object_name = :2', [owner, name], signal)
  return rows.flatMap((row) => textOf(rowValue(row, 'OBJECT_TYPE'))?.toUpperCase() ?? [])
}

/** Where a synonym points, following synonym→synonym links up to `SYNONYM_CHAIN_LIMIT` levels; a database link ends the chain (it is named, not followed). */
export async function resolveSynonym(ctx: OracleQueryContext, owner: string, name: string, signal?: AbortSignal): Promise<{ owner: string; name: string; dbLink?: string } | undefined> {
  let currentOwner = owner
  let currentName = name
  for (let level = 0; level <= SYNONYM_CHAIN_LIMIT; level += 1) {
    const rows = await ctx.query('SELECT table_owner, table_name, db_link FROM sys.all_synonyms WHERE owner = :1 AND synonym_name = :2', [currentOwner, currentName], signal, 1)
    const row = rows[0]
    if (row === undefined) return undefined
    const targetOwner = textOf(rowValue(row, 'TABLE_OWNER')) ?? currentOwner
    const targetName = textOf(rowValue(row, 'TABLE_NAME'))
    const dbLink = textOf(rowValue(row, 'DB_LINK'))
    if (targetName === undefined) return undefined
    if (dbLink !== undefined) return { owner: targetOwner, name: targetName, dbLink }
    currentOwner = targetOwner
    currentName = targetName
    // Only another synonym continues the chain.
    const kinds = await ctx.query('SELECT object_type FROM sys.all_objects WHERE owner = :1 AND object_name = :2', [currentOwner, currentName], signal, 1)
    if (textOf(rowValue(kinds[0] ?? {}, 'OBJECT_TYPE'))?.toUpperCase() !== 'SYNONYM') return { owner: currentOwner, name: currentName }
  }
  return undefined
}

export function createCatalogFacet(ctx: OracleQueryContext): CatalogFacet {
  const catalog: CatalogFacet = {
    async namespaces(signal: AbortSignal): Promise<NamespaceInfo[]> {
      let names: string[]
      if (ctx.profile.maintainedSchemas === 'static') {
        // OceanBase Oracle does not expose ORACLE_MAINTAINED; its profile names the maintained
        // schemas directly. Skip the probe that would always fail on every namespace refresh.
        const rows = await ctx.query('SELECT username AS name FROM sys.all_users ORDER BY username', [], signal)
        names = rows.map((row) => String(rowValue(row, 'NAME') ?? '')).filter((name) => name !== '' && !KNOWN_MAINTAINED_SET.has(name.toUpperCase()))
      } else {
        try {
          const rows = await ctx.query("SELECT username AS name FROM sys.all_users WHERE oracle_maintained = 'N' ORDER BY username", [], signal)
          names = rows.map((row) => String(rowValue(row, 'NAME') ?? '')).filter((name) => name !== '')
        } catch (error) {
          if (!isUnknownIdentifierError(error)) throw error
          const rows = await ctx.query('SELECT username AS name FROM sys.all_users ORDER BY username', [], signal)
          names = rows.map((row) => String(rowValue(row, 'NAME') ?? '')).filter((name) => name !== '' && !KNOWN_MAINTAINED_SET.has(name.toUpperCase()))
        }
      }
      if (!names.includes(ctx.defaultSchema)) names.push(ctx.defaultSchema)
      names.sort((a, b) => a.localeCompare(b))
      return names.map((name) => ({ path: [name], ...(name === ctx.defaultSchema ? { isDefault: true } : {}) }))
    },

    /**
     * Tables, views, materialized views (listed once: `ALL_OBJECTS` carries both a TABLE and a
     * MATERIALIZED VIEW row for one), sequences, triggers, types and synonyms; routines come from
     * `routines()`. Sequences / triggers / synonyms carry their facts in `details`; a synonym's
     * `details.target` is the end of its chain, so the object tree can jump to the base object.
     */
    async objects(namespace: readonly string[], options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> {
      const owner = ownerOf(namespace, ctx)
      const base = 'SELECT o.object_name AS name, o.object_type AS object_type, t.num_rows AS num_rows, c.comments AS comments '
        + 'FROM sys.all_objects o '
        + 'LEFT JOIN sys.all_tables t ON t.owner = o.owner AND t.table_name = o.object_name '
        + 'LEFT JOIN sys.all_tab_comments c ON c.owner = o.owner AND c.table_name = o.object_name '
        + `WHERE o.owner = :1 AND o.object_type IN ${LISTED_TYPES} AND o.object_name NOT LIKE 'BIN$%' `
      const rows = await queryWithFallback(ctx,
        `${base}AND (t.nested IS NULL OR t.nested = 'NO') AND (o.generated IS NULL OR o.generated = 'N') ORDER BY o.object_name`,
        `${base}ORDER BY o.object_name`, [owner], signal)
      // Oracle lists a materialized view as both TABLE and MATERIALIZED VIEW in ALL_OBJECTS.
      // Deduplicate from that listing instead of joining ALL_MVIEWS, which OceanBase Oracle only
      // exposes from V4.3.0 (older tenants answer ORA-00942 for GAPS.ALL_MVIEWS).
      const materializedViews = new Set(rows.flatMap((row) => (
        String(rowValue(row, 'OBJECT_TYPE') ?? '').toUpperCase() === 'MATERIALIZED VIEW'
          ? [String(rowValue(row, 'NAME'))]
          : []
      )))
      const kinds = new Set(rows.map((row) => kindOfObjectType(rowValue(row, 'OBJECT_TYPE'))))
      const details = new Map<string, JsonObject>()
      if (kinds.has('sequence')) {
        const sequences = await ctx.query('SELECT sequence_name, min_value, max_value, increment_by, cycle_flag, order_flag, cache_size, last_number FROM sys.all_sequences WHERE sequence_owner = :1', [owner], signal)
        for (const row of sequences) {
          const min = textOf(rowValue(row, 'MIN_VALUE')), max = textOf(rowValue(row, 'MAX_VALUE')), increment = textOf(rowValue(row, 'INCREMENT_BY'))
          const last = textOf(rowValue(row, 'LAST_NUMBER')), cache = countOf(rowValue(row, 'CACHE_SIZE'))
          details.set(`sequence:${String(rowValue(row, 'SEQUENCE_NAME'))}`, {
            ...(min === undefined ? {} : { minValue: min }), ...(max === undefined ? {} : { maxValue: max }), ...(increment === undefined ? {} : { incrementBy: increment }),
            cycle: flagOf(rowValue(row, 'CYCLE_FLAG')), order: flagOf(rowValue(row, 'ORDER_FLAG')), ...(cache === undefined ? {} : { cacheSize: cache }), ...(last === undefined ? {} : { lastNumber: last }),
          })
        }
      }
      if (kinds.has('trigger')) {
        const triggers = await ctx.query('SELECT trigger_name, trigger_type, triggering_event, table_owner, table_name, status FROM sys.all_triggers WHERE owner = :1', [owner], signal)
        for (const row of triggers) {
          details.set(`trigger:${String(rowValue(row, 'TRIGGER_NAME'))}`, {
            table: String(rowValue(row, 'TABLE_NAME') ?? ''), timing: triggerTiming(rowValue(row, 'TRIGGER_TYPE')), event: triggerEvent(rowValue(row, 'TRIGGERING_EVENT')),
            status: String(rowValue(row, 'STATUS') ?? ''),
          })
        }
      }
      if (kinds.has('synonym')) {
        const synonyms = await ctx.query('SELECT synonym_name FROM sys.all_synonyms WHERE owner = :1', [owner], signal)
        for (const row of synonyms) {
          const name = String(rowValue(row, 'SYNONYM_NAME'))
          const target = await resolveSynonym(ctx, owner, name, signal)
          if (target === undefined) continue
          details.set(`synonym:${name}`, { target: { schema: target.owner, name: target.name, ...(target.dbLink === undefined ? {} : { dbLink: target.dbLink }) } })
        }
      }
      if (kinds.has('type')) {
        const bodies = await ctx.query("SELECT object_name FROM sys.all_objects WHERE owner = :1 AND object_type = 'TYPE BODY'", [owner], signal)
        for (const row of bodies) details.set(`type:${String(rowValue(row, 'OBJECT_NAME'))}:body`, { hasBody: true })
      }
      return rows.flatMap((row): ObjectInfo[] => {
        const name = String(rowValue(row, 'NAME'))
        if (String(rowValue(row, 'OBJECT_TYPE') ?? '').toUpperCase() === 'TABLE' && materializedViews.has(name)) return []
        const kind = kindOfObjectType(rowValue(row, 'OBJECT_TYPE'))
        if (!admitted(options, kind)) return []
        const comment = rowValue(row, 'COMMENTS')
        const estimateRaw = rowValue(row, 'NUM_ROWS')
        const estimate = estimateRaw === null || estimateRaw === undefined ? undefined : Number(estimateRaw)
        const extra = details.get(`${kind}:${name}`) ?? (details.has(`${kind}:${name}:body`) ? details.get(`${kind}:${name}:body`) : undefined)
        return [{
          name, kind, schema: owner,
          ...(comment === null || comment === undefined || String(comment) === '' ? {} : { comment: String(comment) }),
          ...(estimate !== undefined && Number.isFinite(estimate) && estimate >= 0 ? { rowsEstimate: estimate } : {}),
          ...(extra === undefined ? {} : { details: extra }),
        }]
      })
    },

    async describe(ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription> {
      const owner = ownerOf(ref.namespace, ctx)
      let type = await objectType(ctx, owner, ref.name, signal)
      let targetOwner = owner
      let targetName = ref.name
      if (type === 'SYNONYM') {
        // A synonym describes its base object: the editor reads and writes the table it stands for.
        const base = await resolveSynonym(ctx, owner, ref.name, signal)
        if (base === undefined) throw notFoundFault('DC-OBJECT-NOT-FOUND', `Synonym "${owner}.${ref.name}" points to an object that cannot be resolved.`)
        if (base.dbLink !== undefined) throw featureFault('catalog.browse', 'DC-SYNONYM-DBLINK', `Synonym "${owner}.${ref.name}" points to "${base.owner}.${base.name}" on database link ${base.dbLink}; remote objects are not described.`)
        targetOwner = base.owner
        targetName = base.name
        type = await objectType(ctx, targetOwner, targetName, signal)
      }
      if (type === undefined) {
        throw notFoundFault('DC-OBJECT-NOT-FOUND', `Object "${owner}.${ref.name}" was not found, or the account cannot see it.`)
      }
      const kind = kindOfObjectType(type)
      if (kind !== 'table' && kind !== 'view' && kind !== 'materialized-view') {
        return { ref: { namespace: [targetOwner], name: targetName, kind }, kind, columns: [], indexes: [], foreignKeys: [], rowIdentity: { columns: [], kind: 'none' }, checkConstraints: [], triggers: [] }
      }
      // ALL_TAB_COLS (not ALL_TAB_COLUMNS) knows virtual, identity and hidden columns; a dictionary
      // without them is read through the basic view and treats every column as an ordinary one.
      const columnRows = await queryWithFallback(ctx,
        'SELECT c.column_name, c.column_id, c.data_type, c.data_length, c.data_precision, c.data_scale, c.char_length, c.nullable, c.data_default, '
        + 'c.virtual_column, c.identity_column, c.hidden_column, cc.comments '
        + 'FROM sys.all_tab_cols c LEFT JOIN sys.all_col_comments cc ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name '
        + 'WHERE c.owner = :1 AND c.table_name = :2 ORDER BY c.column_id',
        'SELECT c.column_name, c.column_id, c.data_type, c.data_length, c.data_precision, c.data_scale, c.char_length, c.nullable, c.data_default '
        + 'FROM sys.all_tab_columns c WHERE c.owner = :1 AND c.table_name = :2 ORDER BY c.column_id',
        [targetOwner, targetName], signal)
      const columns = columnRows
        .filter((row) => !flagOf(rowValue(row, 'HIDDEN_COLUMN')))
        .map((row, index) => columnFromDictionary(row, index))

      const pkRows = await ctx.query(
        'SELECT c.constraint_name, cc.column_name, cc.position FROM sys.all_constraints c '
        + 'JOIN sys.all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name '
        + "WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type = 'P' ORDER BY cc.position",
        [targetOwner, targetName], signal,
      )
      const primaryKey = pkRows.map((row) => String(rowValue(row, 'COLUMN_NAME')))
      const constraintRows = await ctx.query("SELECT constraint_name, constraint_type FROM sys.all_constraints WHERE owner = :1 AND table_name = :2", [targetOwner, targetName], signal)
      for (const row of constraintRows) {
        const name = textOf(rowValue(row, 'CONSTRAINT_NAME'))
        if (name !== undefined) rememberConstraintTable(name, targetName, targetOwner)
      }
      const indexSql = (withDescend: boolean): string => 'SELECT i.index_name, i.uniqueness, i.index_type, ic.column_name, ic.column_position'
        + (withDescend ? ', ic.descend' : '')
        + ", (SELECT c.constraint_type FROM sys.all_constraints c WHERE c.owner = i.owner AND c.index_name = i.index_name AND c.constraint_type IN ('P', 'U') AND ROWNUM = 1) AS backing "
        + 'FROM sys.all_indexes i JOIN sys.all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name '
        + 'WHERE i.table_owner = :1 AND i.table_name = :2 ORDER BY i.index_name, ic.column_position'
      const indexRows = await queryWithFallback(ctx, indexSql(true), indexSql(false), [targetOwner, targetName], signal)
      const fkRows = await ctx.query(
        'SELECT c.constraint_name, cc.column_name, cc.position, c.delete_rule, rc.owner AS ref_owner, rc.table_name AS ref_table, rcc.column_name AS ref_column '
        + 'FROM sys.all_constraints c '
        + 'JOIN sys.all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name '
        + 'JOIN sys.all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name '
        + 'JOIN sys.all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name AND rcc.position = cc.position '
        + "WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type = 'R' ORDER BY c.constraint_name, cc.position",
        [targetOwner, targetName], signal,
      )
      const checkRows = await queryWithFallback(ctx,
        'SELECT c.constraint_name, c.search_condition_vc, c.search_condition FROM sys.all_constraints c '
        + "WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type = 'C' ORDER BY c.constraint_name",
        "SELECT c.constraint_name, c.search_condition FROM sys.all_constraints c WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type = 'C' ORDER BY c.constraint_name",
        [targetOwner, targetName], signal)
      const triggerRows = await ctx.query(
        "SELECT trigger_name, trigger_type, triggering_event FROM sys.all_triggers WHERE table_owner = :1 AND table_name = :2 AND base_object_type IN ('TABLE', 'VIEW') ORDER BY trigger_name",
        [targetOwner, targetName], signal)
      let partition: PartitionInfo | undefined
      try {
        const partTable = (await ctx.query('SELECT partitioning_type, subpartitioning_type FROM sys.all_part_tables WHERE owner = :1 AND table_name = :2', [targetOwner, targetName], signal, 1))[0]
        const partKeys = partTable === undefined ? [] : await ctx.query("SELECT column_name FROM sys.all_part_key_columns WHERE owner = :1 AND name = :2 AND object_type = 'TABLE' ORDER BY column_position", [targetOwner, targetName], signal)
        partition = foldPartition(partTable, partKeys)
      } catch (error) {
        if (!isUnknownIdentifierError(error)) throw error
      }
      let comment: string | undefined
      try {
        const commentRows = await ctx.query('SELECT comments FROM sys.all_tab_comments WHERE owner = :1 AND table_name = :2', [targetOwner, targetName], signal, 1)
        comment = textOf(rowValue(commentRows[0] ?? {}, 'COMMENTS'))
      } catch (error) {
        if (isUnknownIdentifierError(error)) comment = undefined
        else throw error
      }

      const indexes = foldIndexes(indexRows, primaryKey)
      // A heap table (or materialized view) without a primary key locates its rows by ROWID: the
      // identity is derived from the real columns first, then the pseudo-column is appended to the
      // described columns so the editor reads it with the data. Views have no ROWID.
      const heap = kind === 'table' || kind === 'materialized-view'
      const derived = deriveRowIdentity(indexes, columns, { uniqueKeyFallback: false, ...(heap ? { rowidAliases: [ROWID_COLUMN] } : {}) })
      if (derived.rowIdentity.kind === 'rowid' && !columns.some((column) => column.name.toUpperCase() === ROWID_COLUMN)) columns.push(rowidColumn(columns.length))
      const { rowIdentity, rowIdentityCandidates } = derived
      return {
        ref: { namespace: [targetOwner], name: targetName, kind }, kind, columns,
        indexes, foreignKeys: foldForeignKeys(fkRows),
        rowIdentity,
        ...(rowIdentityCandidates.length === 0 ? {} : { rowIdentityCandidates }),
        checkConstraints: foldChecks(checkRows), triggers: foldTriggers(triggerRows),
        ...(partition === undefined ? {} : { partition }),
        ...(comment === undefined ? {} : { comment }),
      }
    },

    async ddl(ref: ObjectRef, signal: AbortSignal): Promise<string> {
      const owner = ownerOf(ref.namespace, ctx)
      let type = await objectType(ctx, owner, ref.name, signal)
      let targetOwner = owner
      let targetName = ref.name
      if (type === 'SYNONYM') {
        const base = await resolveSynonym(ctx, owner, ref.name, signal)
        if (base === undefined || base.dbLink !== undefined) type = 'SYNONYM'
        else { targetOwner = base.owner; targetName = base.name; type = await objectType(ctx, targetOwner, targetName, signal) ?? 'SYNONYM' }
      }
      if (type === undefined) throw notFoundFault('DC-OBJECT-NOT-FOUND', `Object "${owner}.${ref.name}" was not found, or the account cannot see it.`)
      const metadataType = type.replaceAll(' ', '_')
      try {
        const rows = await ctx.query('SELECT sys.dbms_metadata.get_ddl(:1, :2, :3) AS ddl FROM dual', [metadataType, targetName, targetOwner], signal, 1)
        const ddl = textOf(rowValue(rows[0] ?? {}, 'DDL'))
        if (ddl !== undefined) return ddl
        throw fault('unsupported', 'DC-DDL-EMPTY', `The server returned no DDL for "${targetOwner}.${targetName}".`)
      } catch (error) {
        // A server without DBMS_METADATA answers PLS-00201; a privilege error is never hidden by the fallback.
        if (!ctx.profile.ddlFallback || !(type === 'TABLE' || type === 'VIEW' || type === 'MATERIALIZED VIEW') || !isUnknownIdentifierError(error)) throw error
        const keyword = type === 'VIEW' ? 'VIEW' : 'TABLE'
        const shown = await ctx.query(`SHOW CREATE ${keyword} ${quoteWith(targetOwner, '"')}.${quoteWith(targetName, '"')}`, [], signal, 1)
        const row = shown[0] ?? {}
        const values = Object.values(row).map((value) => (value === null || value === undefined ? '' : String(value)))
        const ddl = values.sort((a, b) => b.length - a.length)[0]
        if (ddl === undefined || ddl === '') throw fault('unsupported', 'DC-DDL-EMPTY', `The server returned no DDL for "${targetOwner}.${targetName}".`)
        return ddl
      }
    },

    /** Standalone procedures / functions (one entry per overload with its argument signature), packages and package bodies. */
    async routines(namespace: readonly string[], options: CatalogRoutinesOptions, signal: AbortSignal): Promise<RoutineInfo[]> {
      const owner = ownerOf(namespace, ctx)
      const base = 'SELECT o.object_name AS name, o.object_type AS object_type, '
        + "(SELECT COUNT(*) FROM sys.all_objects b WHERE b.owner = o.owner AND b.object_name = o.object_name AND b.object_type = 'PACKAGE BODY') AS body_count "
        + "FROM sys.all_objects o WHERE o.owner = :1 AND o.object_type IN ('PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY') AND o.object_name NOT LIKE 'BIN$%' "
      const rows = await queryWithFallback(ctx, `${base}AND (o.generated IS NULL OR o.generated = 'N') ORDER BY o.object_name, o.object_type DESC`, `${base}ORDER BY o.object_name, o.object_type DESC`, [owner], signal)
      let signatures = new Map<string, readonly string[]>()
      if (rows.some((row) => /(?:PROCEDURE|FUNCTION)/.test(String(rowValue(row, 'OBJECT_TYPE'))))) {
        try {
          const args = await ctx.query('SELECT object_name, overload, position, data_type FROM sys.all_arguments WHERE owner = :1 AND package_name IS NULL AND data_level = 0 ORDER BY object_name, overload, position', [owner], signal)
          signatures = foldSignatures(args)
        } catch (error) {
          if (!isUnknownIdentifierError(error)) throw error
        }
      }
      return rows.flatMap((row): RoutineInfo[] => {
        const type = String(rowValue(row, 'OBJECT_TYPE')).toUpperCase()
        const name = String(rowValue(row, 'NAME'))
        const kind: RoutineKind = type === 'FUNCTION' ? 'function' : type === 'PACKAGE BODY' ? 'package-body' : type === 'PACKAGE' ? 'package' : 'procedure'
        if (!admitted(options, kind)) return []
        const extra = kind === 'package' ? { hasBody: countOf(rowValue(row, 'BODY_COUNT')) !== 0 } : {}
        const overloads = kind === 'function' || kind === 'procedure' ? signatures.get(name) ?? [] : []
        if (overloads.length === 0) return [{ namespace: [owner], name, kind, ...extra }]
        // Overloads are told apart by their argument types; the same name is listed once per overload.
        return [...new Set(overloads)].map((signature) => ({ namespace: [owner], name, kind, signature, ...extra }))
      })
    },

    async routineSource(ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource> {
      const owner = ownerOf(ref.namespace, ctx)
      const parsed = parseRoutineName(ref.name)
      const types = await objectTypes(ctx, owner, parsed.name, signal)
      const candidates = types.filter((type) => ROUTINE_SOURCE_TYPES.has(type)).sort((left, right) => ROUTINE_SOURCE_ORDER.indexOf(left) - ROUTINE_SOURCE_ORDER.indexOf(right))
      if (candidates.length === 0) throw notFoundFault('DC-ROUTINE-NOT-FOUND', `Routine "${owner}.${parsed.name}" was not found, or the account cannot see it.`)
      if (parsed.signature !== undefined) {
        // `name(signature)` picks one overload: the source is the same object for every overload, so
        // only the existence of a matching argument list is checked.
        const args = await ctx.query('SELECT object_name, overload, position, data_type FROM sys.all_arguments WHERE owner = :1 AND object_name = :2 AND data_level = 0 ORDER BY overload, position', [owner, parsed.name], signal)
        const overloads = foldSignatures(args).get(parsed.name) ?? []
        if (!overloads.some((signature) => normalizeSignature(signature) === normalizeSignature(parsed.signature!))) {
          throw notFoundFault('DC-ROUTINE-NOT-FOUND', `No overload of "${owner}.${parsed.name}" takes (${parsed.signature})${overloads.length === 0 ? '' : `; candidates: ${parsed.name}${overloads.join(`, ${parsed.name}`)}`}.`)
        }
      }
      const kindOf = (type: string): ObjectKind => kindOfObjectType(type)
      const chosen = ref.kind !== undefined ? candidates.find((type) => kindOf(type) === ref.kind) : undefined
      // A package and its body share a name: the specification is shown unless the body was asked for.
      const type = chosen ?? (candidates.includes('PACKAGE') && candidates.includes('PACKAGE BODY') ? 'PACKAGE' : candidates[0]!)
      const lines = await ctx.query('SELECT text FROM sys.all_source WHERE owner = :1 AND name = :2 AND type = :3 ORDER BY line', [owner, parsed.name, type], signal)
      const source = lines.map((row) => String(rowValue(row, 'TEXT') ?? '')).join('')
      if (source === '') throw fault('permission', 'DC-ROUTINE-SOURCE', `No source is visible for "${owner}.${parsed.name}".`)
      return { ref: { namespace: [owner], name: parsed.name, kind: kindOf(type) }, source }
    },

    async search(text: string, namespace: readonly string[] | undefined, limit: number, options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> {
      const cap = Math.max(0, Math.min(1000, Number.isFinite(limit) ? Math.trunc(limit) : 200))
      if (cap === 0) return []
      const pattern = `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
      const kindCase = "CASE o.object_type WHEN 'TABLE' THEN 'table' WHEN 'VIEW' THEN 'view' WHEN 'MATERIALIZED VIEW' THEN 'materialized-view' "
        + "WHEN 'SEQUENCE' THEN 'sequence' WHEN 'TRIGGER' THEN 'trigger' WHEN 'TYPE' THEN 'type' WHEN 'SYNONYM' THEN 'synonym' "
        + "WHEN 'PROCEDURE' THEN 'procedure' WHEN 'PACKAGE' THEN 'package' WHEN 'PACKAGE BODY' THEN 'package-body' WHEN 'FUNCTION' THEN 'function' ELSE 'other' END AS kind"
      const typeOfKind: Readonly<Partial<Record<ObjectKind, string>>> = {
        table: 'TABLE', view: 'VIEW', 'materialized-view': 'MATERIALIZED VIEW', sequence: 'SEQUENCE', trigger: 'TRIGGER',
        type: 'TYPE', synonym: 'SYNONYM', procedure: 'PROCEDURE', function: 'FUNCTION', package: 'PACKAGE', 'package-body': 'PACKAGE BODY',
      }
      const requestedTypes = options.kinds === undefined ? undefined
        : [...new Set(options.kinds.flatMap((kind) => typeOfKind[kind] === undefined ? [] : [typeOfKind[kind]!]))]
      if (requestedTypes !== undefined && requestedTypes.length === 0) return []
      // The limit must be applied after the kind filter. Filtering only in JavaScript after ROWNUM
      // let a page of matching tables starve every requested sequence/trigger beyond that page.
      const kindCondition = requestedTypes === undefined ? '' : `AND o.object_type IN (${requestedTypes.map((type) => `'${type}'`).join(', ')}) `
      const from = `FROM sys.all_objects o WHERE o.object_type IN ${SEARCHABLE_TYPES} `
        + `AND UPPER(o.object_name) LIKE UPPER(:1) ESCAPE '\\' ${kindCondition}`
      let filter: string
      let binds: unknown[]
      let useFallback = false
      if (namespace !== undefined && namespace.length > 0) {
        const owner = ownerOf(namespace, ctx)
        filter = 'AND o.owner = :2 '
        binds = [pattern, owner, cap]
      } else if (ctx.profile.maintainedSchemas === 'server') {
        filter = 'AND o.owner IN (SELECT username FROM sys.all_users WHERE oracle_maintained = \'N\' OR username = :2) '
        binds = [pattern, ctx.defaultSchema, cap]
      } else {
        filter = `AND o.owner NOT IN (${OB_MAINTAINED_SCHEMAS.map((name) => `'${name}'`).join(', ')}) `
        binds = [pattern, cap]
        useFallback = true
      }
      const sql = `SELECT schema_name, name, kind FROM (SELECT o.owner AS schema_name, o.object_name AS name, ${kindCase} ${from}${filter}ORDER BY o.object_name, o.owner) WHERE ROWNUM <= :${binds.length}`
      let rows: OracleRow[]
      try {
        rows = await ctx.query(sql, binds, signal)
      } catch (error) {
        if (useFallback || !isUnknownIdentifierError(error)) throw error
        const fallbackFilter = `AND o.owner NOT IN (${OB_MAINTAINED_SCHEMAS.map((name) => `'${name}'`).join(', ')}) ${kindCondition}`
        const fallbackSql = `SELECT schema_name, name, kind FROM (SELECT o.owner AS schema_name, o.object_name AS name, ${kindCase} ${from}${fallbackFilter}ORDER BY o.object_name, o.owner) WHERE ROWNUM <= :2`
        rows = await ctx.query(fallbackSql, [pattern, cap], signal)
      }
      return rows.flatMap((row) => {
        const kind = String(rowValue(row, 'KIND')) as ObjectKind
        if (!admitted(options, kind)) return []
        return { name: String(rowValue(row, 'NAME')), kind, schema: String(rowValue(row, 'SCHEMA_NAME') ?? '') }
      })
    },
  }
  return catalog
}

/** `ALL_SOURCE` types the driver can show source for, in the order an unqualified name is resolved (a package before its body). */
const ROUTINE_SOURCE_ORDER: readonly string[] = ['FUNCTION', 'PROCEDURE', 'PACKAGE', 'PACKAGE BODY', 'TYPE', 'TYPE BODY']
const ROUTINE_SOURCE_TYPES: ReadonlySet<string> = new Set(ROUTINE_SOURCE_ORDER)

/** `name(signature)` → the bare name and the signature when given (`add(number, varchar2)`); a quoted name keeps its case. */
export function parseRoutineName(name: string): { name: string; signature?: string } {
  const quoted = /^\s*"((?:""|[^"])*)"\s*(?:\((.*)\)\s*)?$/.exec(name)
  if (quoted !== null) return { name: quoted[1]!.replaceAll('""', '"'), ...(quoted[2] === undefined || quoted[2].trim() === '' ? {} : { signature: quoted[2].trim() }) }
  const match = /^\s*([^\s(]+)\s*(?:\((.*)\)\s*)?$/.exec(name)
  if (match === null) return { name: name.trim() }
  return { name: match[1]!.toUpperCase(), ...(match[2] === undefined || match[2].trim() === '' ? {} : { signature: match[2].trim() }) }
}

/** Case, whitespace and parenthesis independent form of a signature for comparison (`(NUMBER, VARCHAR2)` ≡ `number, varchar2`). */
export function normalizeSignature(signature: string): string {
  return signature.toLowerCase().replace(/\s+/g, '').replace(/[()]/g, '')
}

/** `ALL_ARGUMENTS` rows (position 0 is a function's return value) → the signatures of a name, one per overload: `(number, varchar2)`. */
export function foldSignatures(args: readonly OracleRow[]): Map<string, readonly string[]> {
  const signatures = new Map<string, readonly string[]>()
  const byOverload = groupRows(args.filter((row) => (countOf(rowValue(row, 'POSITION')) ?? 0) > 0), (row) => `${String(rowValue(row, 'OBJECT_NAME'))}\u0000${textOf(rowValue(row, 'OVERLOAD')) ?? ''}`)
  for (const [key, parts] of byOverload) {
    const name = key.slice(0, key.indexOf('\u0000'))
    const types = parts
      .map((row) => ({ position: countOf(rowValue(row, 'POSITION')) ?? 0, type: String(rowValue(row, 'DATA_TYPE') ?? '').toLowerCase() }))
      .sort((left, right) => left.position - right.position)
      .map((part) => part.type)
    const list = [...(signatures.get(name) ?? []), `(${types.join(', ')})`]
    signatures.set(name, list)
  }
  return signatures
}

export function createSessionsFacet(ctx: OracleQueryContext): SessionAdminFacet {
  const serials = new Map<number, number>()
  let workingQuery: 'full' | 'basic' | undefined
  const sessionView = performanceViewName(ctx.profile, 'v$session')
  const sqlView = performanceViewName(ctx.profile, 'v$sql')

  // The workbench's own session is listed too (marked `self`); it can never be killed from here.
  const fullSql = (): string => {
    const columns = 's.sid AS sid, s.serial# AS serial, s.username AS username, s.machine AS machine, s.program AS program, '
      + 's.schemaname AS schemaname, s.status AS status, s.last_call_et AS last_call_et, s.sql_id AS sql_id, '
      + 's.event AS event, s.wait_class AS wait_class, s.blocking_session AS blocking_session, s.final_blocking_session AS final_blocking_session, '
      + "CASE WHEN s.audsid = SYS_CONTEXT('USERENV', 'SESSIONID') THEN 'Y' ELSE 'N' END AS is_self"
    return `SELECT ${columns} FROM ${sessionView} s WHERE s.type = 'USER' ORDER BY s.last_call_et DESC`
  }
  const basicSql = (): string => {
    const columns = 's.sid AS sid, s.serial# AS serial, s.username AS username, s.machine AS machine, '
      + 's.schemaname AS schemaname, s.status AS status, s.last_call_et AS last_call_et, '
      + "CASE WHEN s.audsid = SYS_CONTEXT('USERENV', 'SESSIONID') THEN 'Y' ELSE 'N' END AS is_self"
    return `SELECT ${columns} FROM ${sessionView} s WHERE s.type = 'USER' ORDER BY s.last_call_et DESC`
  }

  return {
    async list(signal: AbortSignal): Promise<ServerSession[]> {
      let rows: OracleRow[]
      if (workingQuery === 'basic') rows = await ctx.query(basicSql(), [], signal)
      else {
        try {
          rows = await ctx.query(fullSql(), [], signal)
          workingQuery = 'full'
        } catch (error) {
          if (workingQuery === 'full' || !isUnknownIdentifierError(error)) throw error
          rows = await ctx.query(basicSql(), [], signal)
          workingQuery = 'basic'
        }
      }
      serials.clear()
      const sessions: ServerSession[] = rows.map((row) => {
        const sid = countOf(rowValue(row, 'SID')) ?? 0
        const serial = countOf(rowValue(row, 'SERIAL'))
        if (serial !== undefined) serials.set(sid, serial)
        const event = textOf(rowValue(row, 'EVENT'))
        const waitClass = textOf(rowValue(row, 'WAIT_CLASS'))
        const blockers = [...new Set([rowValue(row, 'BLOCKING_SESSION'), rowValue(row, 'FINAL_BLOCKING_SESSION')]
          .map((value) => countOf(value)).filter((value): value is number => value !== undefined && value > 0))]
          .map((value) => String(value))
        const self = flagOf(rowValue(row, 'IS_SELF')) || (ctx.selfSid !== undefined && sid === ctx.selfSid)
        return {
          id: sid,
          ...(textOf(rowValue(row, 'USERNAME')) === undefined ? {} : { user: String(rowValue(row, 'USERNAME')) }),
          ...(textOf(rowValue(row, 'MACHINE')) === undefined ? {} : { host: String(rowValue(row, 'MACHINE')) }),
          namespace: textOf(rowValue(row, 'SCHEMANAME')) ?? null,
          ...(textOf(rowValue(row, 'PROGRAM')) === undefined ? {} : { command: String(rowValue(row, 'PROGRAM')) }),
          state: textOf(rowValue(row, 'STATUS')) ?? null,
          ...(countOf(rowValue(row, 'LAST_CALL_ET')) === undefined ? {} : { elapsedSeconds: countOf(rowValue(row, 'LAST_CALL_ET'))! }),
          statement: null,
          ...(self ? { self: true } : {}),
          waitEvent: event === undefined ? waitClass ?? null : waitClass === undefined ? event : `${waitClass}:${event}`,
          ...(blockers.length === 0 ? {} : { blockedBy: blockers }),
        }
      })
      // SQL text is optional: V$SQL may be invisible even when V$SESSION is readable.
      const ids = [...new Set(rows.map((row) => textOf(rowValue(row, 'SQL_ID'))).filter((value): value is string => value !== undefined))]
      if (ids.length > 0) {
        try {
          const placeholders = ids.map((_, index) => `:${index + 1}`).join(', ')
          const textRows = await ctx.query(`SELECT sql_id, MIN(sql_text) AS sql_text FROM ${sqlView} WHERE sql_id IN (${placeholders}) GROUP BY sql_id`, ids, signal)
          const byId = new Map(textRows.map((row) => [String(rowValue(row, 'SQL_ID')), textOf(rowValue(row, 'SQL_TEXT')) ?? null]))
          for (let index = 0; index < rows.length; index += 1) {
            const id = textOf(rowValue(rows[index]!, 'SQL_ID'))
            if (id !== undefined && byId.has(id)) sessions[index] = { ...sessions[index]!, statement: byId.get(id) ?? null }
          }
        } catch (error) {
          if (signal.aborted) throw error
          const classified = error instanceof Error && 'message' in error ? String(error.message) : ''
          if (/closed|not connected|communication channel/i.test(classified)) throw error
        }
      }
      return sessions
    },
    async kill(id: string | number, options: SessionKillOptions, signal: AbortSignal): Promise<void> {
      if (options.mode !== 'terminate') {
        throw featureFault('session.kill', 'DC-SESSION-KILL-MODE', `Oracle session administration cannot "${options.mode}" a session; only "terminate" (ALTER SYSTEM KILL SESSION) is available.`)
      }
      const sid = typeof id === 'number' ? id : (/^\d+$/.test(String(id).trim()) ? Number(String(id).trim()) : NaN)
      if (!Number.isInteger(sid) || sid < 0) throw fault('protocol', 'DC-SESSION-ID', 'A session id is a non-negative integer.')
      if (ctx.selfSid !== undefined && sid === ctx.selfSid) {
        throw fault('protocol', 'DC-SESSION-SELF', 'This is the workbench session; it cannot be killed from here.')
      }
      const serial = serials.get(sid)
      if (serial === undefined) throw notFoundFault('DC-SESSION-NOT-FOUND', 'The session is no longer present in the latest listing.')
      await ctx.query(`ALTER SYSTEM KILL SESSION '${sid},${serial}' IMMEDIATE`, [], signal)
      serials.delete(sid)
    },
  }
}
