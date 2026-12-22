import type {
  CatalogFacet, ColumnMetadata, ObjectDescription, ObjectInfo, ObjectKind,
  ObjectRef, PlanOutcome, PlannerFacet, RoutineInfo, RoutineSource, ServerSession, SessionAdminFacet,
} from '@dsh-data-center/driver-sdk/runtime'
import type { ForeignKeyInfo, IndexInfo, NamespaceInfo, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import { deriveRowIdentity, groupRows, planNormalizer, quoteIdentifier as quoteWith, unsupportedFeature } from '@dsh-data-center/driver-sdk/runtime'
import type { OracleProfile } from './profile.ts'
import { fault, isUnknownIdentifierError, notFoundFault } from './errors.ts'
import { logicalTypeForNativeType } from './values.ts'

export type OracleRow = Record<string, unknown>
export type OracleQuery = (sql: string, binds?: readonly unknown[], signal?: AbortSignal, maxRows?: number) => Promise<OracleRow[]>

export interface OracleQueryContext {
  readonly profile: OracleProfile
  readonly defaultSchema: string
  readonly selfSid?: number
  readonly query: OracleQuery
}

/** Servers that do not expose ORACLE_MAINTAINED (or reject the column) are filtered against this conservative list. */
const OB_MAINTAINED_SCHEMAS = [
  'SYS', 'SYSTEM', 'ORAAUDITOR', 'LBACSYS', 'MDSYS', 'DBSNMP', 'OUTLN', 'AUDSYS', 'WMSYS', 'XDB', 'CTXSYS', 'ORDSYS',
  'ORDPLUGINS', 'ORDINTER', 'ORDDATA', 'OLAPSYS', 'EXFSYS', 'APPQOSSYS', 'DVSYS', 'DVFSYS', 'GSMCATUSER', 'GSMUSER',
  'OJVMSYS', 'DBSFWUSER', 'REMOTE_SCHEDULER_AGENT', 'SI_INFORMTN_SCHEMA', 'ANONYMOUS', 'DIP', 'ORACLE_OCM',
] as const
const KNOWN_MAINTAINED_SET = new Set<string>(OB_MAINTAINED_SCHEMAS)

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

function ownerOf(namespace: readonly string[], ctx: OracleQueryContext): string {
  if (namespace.length > 1) throw fault('protocol', 'DC-NAMESPACE-LEVELS', 'Oracle objects use a single schema namespace level.')
  const owner = (namespace[0] ?? '').trim() || ctx.defaultSchema
  if (owner === '') throw fault('protocol', 'DC-NAMESPACE-MISSING', 'A schema name is required.')
  return owner
}

export function kindOfObjectType(objectType: unknown): ObjectKind {
  switch (String(objectType ?? '').toUpperCase()) {
    case 'TABLE': return 'table'
    case 'VIEW': return 'view'
    case 'MATERIALIZED VIEW': return 'materialized-view'
    case 'PROCEDURE': case 'PACKAGE': case 'PACKAGE BODY': return 'procedure'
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
  if (type === 'NUMBER') return precision === undefined ? type : scale === 0 ? `${type}(${precision})` : `${type}(${precision},${scale ?? 0})`
  if (type === 'FLOAT') return precision === undefined ? type : `${type}(${precision})`
  if (type === 'VARCHAR2' || type === 'CHAR' || type === 'NVARCHAR2' || type === 'NCHAR') return charLength === undefined ? type : `${type}(${charLength})`
  if (type === 'RAW') return length === undefined ? type : `${type}(${length})`
  if (type.startsWith('TIMESTAMP') && !type.includes('(') && scale !== undefined) return type.replace('TIMESTAMP', `TIMESTAMP(${scale})`)
  return type
}

function columnFromDictionary(row: OracleRow, ordinal: number): ColumnMetadata {
  const nativeType = oracleTypeName(row)
  const virtual = String(rowValue(row, 'VIRTUAL_COLUMN') ?? '').toUpperCase() === 'YES'
  const identity = String(rowValue(row, 'IDENTITY_COLUMN') ?? '').toUpperCase() === 'YES'
  return {
    name: String(rowValue(row, 'COLUMN_NAME')),
    ordinal,
    nativeType,
    logicalType: logicalTypeForNativeType(nativeType),
    nullable: String(rowValue(row, 'NULLABLE') ?? '').toUpperCase() === 'Y',
    editable: !virtual && !identity,
    generated: virtual,
    identity,
  }
}

export function foldIndexes(rows: readonly OracleRow[], primaryKeyColumns: readonly string[]): IndexInfo[] {
  const folded: { name: string; unique: boolean; type: string; columns: string[] }[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(rowValue(row, 'INDEX_NAME')))) {
    folded.push({
      name, unique: String(rowValue(parts[0] ?? {}, 'UNIQUENESS') ?? '').toUpperCase() === 'UNIQUE',
      type: String(rowValue(parts[0] ?? {}, 'INDEX_TYPE') ?? ''),
      columns: parts.flatMap((row) => textOf(rowValue(row, 'COLUMN_NAME')) ?? []),
    })
  }
  const rank: Record<IndexInfo['kind'], number> = { primary: 0, unique: 1, nonUnique: 2, fulltext: 3, spatial: 4 }
  return folded.map((index) => {
    const isPrimary = index.unique && primaryKeyColumns.length > 0
      && primaryKeyColumns.every((name, position) => index.columns[position] === name)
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

export function foldForeignKeys(rows: readonly OracleRow[]): ForeignKeyInfo[] {
  const keys: ForeignKeyInfo[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(rowValue(row, 'CONSTRAINT_NAME')))) {
    keys.push({
      name, columns: parts.flatMap((row) => textOf(rowValue(row, 'COLUMN_NAME')) ?? []),
      references: {
        namespace: [String(rowValue(parts[0] ?? {}, 'REF_OWNER') ?? '')], table: String(rowValue(parts[0] ?? {}, 'REF_TABLE') ?? ''),
        columns: parts.flatMap((row) => textOf(rowValue(row, 'REF_COLUMN')) ?? []),
      },
    })
  }
  return keys
}

async function objectType(ctx: OracleQueryContext, owner: string, name: string, signal?: AbortSignal): Promise<string | undefined> {
  const rows = await ctx.query(
    'SELECT object_type FROM all_objects WHERE owner = :1 AND object_name = :2 '
    + "ORDER BY CASE object_type WHEN 'TABLE' THEN 0 WHEN 'VIEW' THEN 1 WHEN 'MATERIALIZED VIEW' THEN 2 "
    + "WHEN 'FUNCTION' THEN 3 WHEN 'PROCEDURE' THEN 4 WHEN 'PACKAGE' THEN 5 WHEN 'PACKAGE BODY' THEN 6 ELSE 9 END",
    [owner, name], signal,
  )
  return textOf(rowValue(rows[0] ?? {}, 'OBJECT_TYPE'))
}

function normalizedRef(ref: ObjectRef, owner: string, kind: ObjectKind): ObjectRef {
  return { namespace: [owner], name: ref.name, kind }
}

export function createCatalogFacet(ctx: OracleQueryContext): CatalogFacet {
  const catalog: CatalogFacet = {
    async namespaces(signal: AbortSignal): Promise<NamespaceInfo[]> {
      let names: string[]
      try {
        const rows = await ctx.query("SELECT username AS name FROM all_users WHERE oracle_maintained = 'N' ORDER BY username", [], signal)
        names = rows.map((row) => String(rowValue(row, 'NAME') ?? '')).filter((name) => name !== '')
      } catch (error) {
        if (!isUnknownIdentifierError(error)) throw error
        const rows = await ctx.query('SELECT username AS name FROM all_users ORDER BY username', [], signal)
        names = rows.map((row) => String(rowValue(row, 'NAME') ?? '')).filter((name) => name !== '' && !KNOWN_MAINTAINED_SET.has(name.toUpperCase()))
      }
      if (!names.includes(ctx.defaultSchema)) names.push(ctx.defaultSchema)
      names.sort((a, b) => a.localeCompare(b))
      return names.map((name) => ({ name, ...(name === ctx.defaultSchema ? { isDefault: true } : {}) }))
    },

    async objects(namespace: readonly string[], signal: AbortSignal): Promise<ObjectInfo[]> {
      const owner = ownerOf(namespace, ctx)
      const base = 'SELECT o.object_name AS name, o.object_type AS object_type, t.num_rows AS num_rows, c.comments AS comments '
        + 'FROM all_objects o '
        + 'LEFT JOIN all_tables t ON t.owner = o.owner AND t.table_name = o.object_name '
        + 'LEFT JOIN all_tab_comments c ON c.owner = o.owner AND c.table_name = o.object_name '
        + "WHERE o.owner = :1 AND o.object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW') AND o.object_name NOT LIKE 'BIN$%' "
      let rows: OracleRow[]
      try {
        rows = await ctx.query(`${base}AND (o.generated IS NULL OR o.generated = 'N') ORDER BY o.object_name`, [owner], signal)
      } catch (error) {
        if (!isUnknownIdentifierError(error)) throw error
        rows = await ctx.query(`${base}ORDER BY o.object_name`, [owner], signal)
      }
      return rows.map((row) => {
        const comment = rowValue(row, 'COMMENTS')
        const estimateRaw = rowValue(row, 'NUM_ROWS')
        const estimate = estimateRaw === null || estimateRaw === undefined ? undefined : Number(estimateRaw)
        return {
          name: String(rowValue(row, 'NAME')),
          kind: kindOfObjectType(rowValue(row, 'OBJECT_TYPE')),
          schema: owner,
          ...(comment === null || comment === undefined || String(comment) === '' ? {} : { comment: String(comment) }),
          ...(estimate !== undefined && Number.isFinite(estimate) && estimate >= 0 ? { rowsEstimate: estimate } : {}),
        }
      })
    },

    async describe(ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription> {
      const owner = ownerOf(ref.namespace, ctx)
      const type = await objectType(ctx, owner, ref.name, signal)
      if (type === undefined) {
        throw notFoundFault('DC-OBJECT-NOT-FOUND', `Object "${owner}.${ref.name}" was not found, or the account cannot see it.`)
      }
      const kind = kindOfObjectType(type)
      const fullColumnsSql = 'SELECT c.column_name, c.column_id, c.data_type, c.data_length, c.data_precision, c.data_scale, c.char_length, '
        + 'c.nullable, c.data_default, c.virtual_column, c.identity_column, c.hidden_column '
        + 'FROM all_tab_columns c WHERE c.owner = :1 AND c.table_name = :2 ORDER BY c.column_id'
      const basicColumnsSql = 'SELECT c.column_name, c.column_id, c.data_type, c.data_length, c.data_precision, c.data_scale, c.char_length, '
        + 'c.nullable, c.data_default '
        + 'FROM all_tab_columns c WHERE c.owner = :1 AND c.table_name = :2 ORDER BY c.column_id'
      let columnRows: OracleRow[]
      try {
        columnRows = await ctx.query(fullColumnsSql, [owner, ref.name], signal)
      } catch (error) {
        if (!isUnknownIdentifierError(error)) throw error
        columnRows = await ctx.query(basicColumnsSql, [owner, ref.name], signal)
      }
      const columns = columnRows
        .filter((row) => String(rowValue(row, 'HIDDEN_COLUMN') ?? 'NO').toUpperCase() !== 'YES')
        .map((row, index) => columnFromDictionary(row, index))

      const pkRows = await ctx.query(
        'SELECT cc.column_name, cc.position FROM all_constraints c '
        + 'JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name '
        + "WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type = 'P' ORDER BY cc.position",
        [owner, ref.name], signal,
      )
      const primaryKey = pkRows.map((row) => String(rowValue(row, 'COLUMN_NAME')))
      const indexRows = await ctx.query(
        'SELECT i.index_name, i.uniqueness, i.index_type, ic.column_name, ic.column_position '
        + 'FROM all_indexes i JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name '
        + 'WHERE i.table_owner = :1 AND i.table_name = :2 ORDER BY i.index_name, ic.column_position',
        [owner, ref.name], signal,
      )
      const fkRows = await ctx.query(
        'SELECT c.constraint_name, cc.column_name, cc.position, rc.owner AS ref_owner, rc.table_name AS ref_table, rcc.column_name AS ref_column '
        + 'FROM all_constraints c '
        + 'JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name '
        + 'JOIN all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name '
        + 'JOIN all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name AND rcc.position = cc.position '
        + "WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type = 'R' ORDER BY c.constraint_name, cc.position",
        [owner, ref.name], signal,
      )
      let comment: string | undefined
      try {
        const commentRows = await ctx.query('SELECT comments FROM all_tab_comments WHERE owner = :1 AND table_name = :2', [owner, ref.name], signal, 1)
        comment = textOf(rowValue(commentRows[0] ?? {}, 'COMMENTS'))
      } catch (error) {
        if (isUnknownIdentifierError(error)) comment = undefined
        else throw error
      }
      return {
        ref: normalizedRef(ref, owner, kind), kind, columns,
        indexes: foldIndexes(indexRows, primaryKey), foreignKeys: foldForeignKeys(fkRows),
        // Only the constraint-derived primary key locates rows; a unique index is never suggested without one.
        rowIdentity: deriveRowIdentity(primaryKey.length > 0 ? [{ name: 'PRIMARY', kind: 'primary', columns: primaryKey }] : [], columns, { uniqueKeyFallback: false }).rowIdentity,
        ...(comment === undefined ? {} : { comment }),
      }
    },

    async ddl(ref: ObjectRef, signal: AbortSignal): Promise<string> {
      const owner = ownerOf(ref.namespace, ctx)
      const type = await objectType(ctx, owner, ref.name, signal)
      if (type === undefined) throw notFoundFault('DC-OBJECT-NOT-FOUND', `Object "${owner}.${ref.name}" was not found, or the account cannot see it.`)
      const metadataType = type.replaceAll(' ', '_')
      try {
        const rows = await ctx.query('SELECT dbms_metadata.get_ddl(:1, :2, :3) AS ddl FROM dual', [metadataType, ref.name, owner], signal, 1)
        const ddl = textOf(rowValue(rows[0] ?? {}, 'DDL'))
        if (ddl !== undefined) return ddl
        throw fault('unsupported', 'DC-DDL-EMPTY', `The server returned no DDL for "${owner}.${ref.name}".`)
      } catch (error) {
        // A server without DBMS_METADATA answers PLS-00201; a privilege error is never hidden by the fallback.
        if (!ctx.profile.ddlFallback || !(type === 'TABLE' || type === 'VIEW' || type === 'MATERIALIZED VIEW') || !isUnknownIdentifierError(error)) throw error
        const keyword = type === 'VIEW' ? 'VIEW' : 'TABLE'
        const shown = await ctx.query(`SHOW CREATE ${keyword} ${quoteWith(owner, '"')}.${quoteWith(ref.name, '"')}`, [], signal, 1)
        const row = shown[0] ?? {}
        const values = Object.values(row).map((value) => (value === null || value === undefined ? '' : String(value)))
        const ddl = values.sort((a, b) => b.length - a.length)[0]
        if (ddl === undefined || ddl === '') throw fault('unsupported', 'DC-DDL-EMPTY', `The server returned no DDL for "${owner}.${ref.name}".`)
        return ddl
      }
    },

    async routines(namespace: readonly string[], signal: AbortSignal): Promise<RoutineInfo[]> {
      const owner = ownerOf(namespace, ctx)
      const base = 'SELECT object_name AS name, object_type AS object_type FROM all_objects '
        + "WHERE owner = :1 AND object_type IN ('PROCEDURE', 'FUNCTION', 'PACKAGE') AND object_name NOT LIKE 'BIN$%' "
      let rows: OracleRow[]
      try {
        rows = await ctx.query(`${base}AND (generated IS NULL OR generated = 'N') ORDER BY object_type, object_name`, [owner], signal)
      } catch (error) {
        if (!isUnknownIdentifierError(error)) throw error
        rows = await ctx.query(`${base}ORDER BY object_type, object_name`, [owner], signal)
      }
      return rows.map((row) => ({
        namespace: [owner], name: String(rowValue(row, 'NAME')),
        kind: String(rowValue(row, 'OBJECT_TYPE')).toUpperCase() === 'FUNCTION' ? 'function' : 'procedure',
      }))
    },

    async routineSource(ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource> {
      const owner = ownerOf(ref.namespace, ctx)
      const typeRows = await ctx.query(
        'SELECT object_type FROM all_objects WHERE owner = :1 AND object_name = :2 '
        + "AND object_type IN ('PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY') "
        + "ORDER BY CASE object_type WHEN 'FUNCTION' THEN 1 WHEN 'PROCEDURE' THEN 2 WHEN 'PACKAGE' THEN 3 ELSE 4 END",
        [owner, ref.name], signal, 1,
      )
      const type = textOf(rowValue(typeRows[0] ?? {}, 'OBJECT_TYPE'))
      if (type === undefined) throw notFoundFault('DC-ROUTINE-NOT-FOUND', `Routine "${owner}.${ref.name}" was not found, or the account cannot see it.`)
      const lines = await ctx.query('SELECT text FROM all_source WHERE owner = :1 AND name = :2 AND type = :3 ORDER BY line', [owner, ref.name, type], signal)
      const source = lines.map((row) => String(rowValue(row, 'TEXT') ?? '')).join('')
      if (source === '') throw fault('permission', 'DC-ROUTINE-SOURCE', `No source is visible for "${owner}.${ref.name}".`)
      const kind: ObjectKind = type === 'FUNCTION' ? 'function' : 'procedure'
      return { ref: normalizedRef(ref, owner, kind), source }
    },

    async search(text: string, namespace: readonly string[] | undefined, limit: number, signal: AbortSignal): Promise<ObjectInfo[]> {
      const cap = Math.max(0, Math.min(1000, Number.isFinite(limit) ? Math.trunc(limit) : 200))
      if (cap === 0) return []
      const pattern = `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
      const kindCase = "CASE o.object_type WHEN 'TABLE' THEN 'table' WHEN 'VIEW' THEN 'view' WHEN 'MATERIALIZED VIEW' THEN 'materialized-view' "
        + "WHEN 'PROCEDURE' THEN 'procedure' WHEN 'PACKAGE' THEN 'procedure' WHEN 'FUNCTION' THEN 'function' ELSE 'other' END AS kind"
      const from = "FROM all_objects o WHERE o.object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE') "
        + "AND UPPER(o.object_name) LIKE UPPER(:1) ESCAPE '\\' "
      let filter: string
      let binds: unknown[]
      let useFallback = false
      if (namespace !== undefined && namespace.length > 0) {
        const owner = ownerOf(namespace, ctx)
        filter = 'AND o.owner = :2 '
        binds = [pattern, owner, cap]
      } else if (ctx.profile.maintainedSchemas === 'server') {
        filter = 'AND o.owner IN (SELECT username FROM all_users WHERE oracle_maintained = \'N\' OR username = :2) '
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
        const fallbackFilter = `AND o.owner NOT IN (${OB_MAINTAINED_SCHEMAS.map((name) => `'${name}'`).join(', ')}) `
        const fallbackSql = `SELECT schema_name, name, kind FROM (SELECT o.owner AS schema_name, o.object_name AS name, ${kindCase} ${from}${fallbackFilter}ORDER BY o.object_name, o.owner) WHERE ROWNUM <= :2`
        rows = await ctx.query(fallbackSql, [pattern, cap], signal)
      }
      return rows.map((row) => ({
        name: String(rowValue(row, 'NAME')), kind: kindOfObjectType(rowValue(row, 'KIND')),
        schema: String(rowValue(row, 'SCHEMA_NAME') ?? ''),
      }))
    },
  }
  return catalog
}

let planSequence = 0

function planNumber(cell: string | undefined): number | undefined {
  if (cell === undefined) return undefined
  const match = /[-+]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)/.exec(cell)
  if (match === null) return undefined
  const value = Number(match[0].replaceAll(',', ''))
  return Number.isFinite(value) ? value : undefined
}

/**
 * BASIC +ROWS +COST text is still a tree via indentation. Normalize only the facts that are present;
 * a Predicate Information section, notes or an unfamiliar table simply yield no extra nodes.
 */
export function normalizeOraclePlan(text: string): PlanTree | undefined {
  const lines = text.split(/\r?\n/)
  const headerLine = lines.find((line) => line.includes('|') && /\|\s*Id\s*\|/.test(line) && /\bOperation\b/.test(line))
  if (headerLine === undefined) return undefined
  const header = headerLine.split('|').map((cell) => cell.trim())
  const idAt = header.findIndex((cell) => cell === 'Id')
  const operationAt = header.findIndex((cell) => cell === 'Operation')
  const nameAt = header.findIndex((cell) => cell === 'Name')
  const rowsAt = header.findIndex((cell) => cell === 'Rows')
  const costAt = header.findIndex((cell) => cell.startsWith('Cost'))
  if (idAt < 0 || operationAt < 0) return undefined
  const plan = planNormalizer()
  for (const line of lines) {
    if (plan.isFull()) break
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    const cells = trimmed.split('|').map((cell) => cell.trimEnd())
    const id = (cells[idAt] ?? '').replaceAll('*', '').trim()
    if (!/^\d+$/.test(id)) continue
    const rawOperation = cells[operationAt] ?? ''
    const operation = rawOperation.trim()
    if (operation === '') continue
    const leading = rawOperation.length - rawOperation.trimStart().length
    const depth = Math.max(0, leading - 1)
    const name = nameAt >= 0 ? (cells[nameAt] ?? '').trim() : ''
    const upper = operation.toUpperCase()
    const isTable = name !== '' && (upper.includes('TABLE ACCESS') || upper.startsWith('TABLE'))
    const isIndex = name !== '' && !isTable && upper.includes('INDEX')
    const table = isTable ? name : undefined
    const index = isIndex ? name : undefined
    const estimatedRows = rowsAt >= 0 ? planNumber(cells[rowsAt]) : undefined
    const cost = costAt >= 0 ? planNumber(cells[costAt]) : undefined
    plan.addNode({
      depth, operation,
      ...(table === undefined ? {} : { table }), ...(index === undefined ? {} : { index }),
      ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(cost === undefined ? {} : { cost }),
    })
    if (table !== undefined) plan.addTable({ name: table, ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(index === undefined ? {} : { index }) })
  }
  return plan.tree()
}

export function createPlannerFacet(ctx: OracleQueryContext): PlannerFacet {
  return {
    async explain(sql: string, options: { analyze: boolean; signal: AbortSignal }): Promise<PlanOutcome> {
      if (options.analyze) {
        throw unsupportedFeature('planner.analyze', 'Actual-plan analysis is not implemented by the Oracle DriverPack.')
      }
      if (!ctx.profile.plannerEstimated) {
        throw unsupportedFeature('planner.estimated', `Estimated execution plans are not verified for ${ctx.profile.label}.`)
      }
      if (sql.trim() === '') throw fault('protocol', 'DC-EMPTY-SQL', 'Cannot explain an empty statement.')
      planSequence += 1
      const statementId = `DC_${Date.now().toString(36)}_${planSequence.toString(36)}`.toUpperCase().slice(0, 30)
      let primaryError: unknown
      try {
        await ctx.query(`EXPLAIN PLAN SET STATEMENT_ID = '${statementId}' FOR ${sql}`, [], options.signal)
        const rows = await ctx.query(
          `SELECT plan_table_output AS p FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, '${statementId}', 'BASIC +ROWS +COST +PREDICATE')) t`,
          [], options.signal,
        )
        const text = rows.map((row) => String(rowValue(row, 'P') ?? '')).join('\n').replace(/\s+$/, '')
        if (text === '') throw fault('unknown', 'DC-PLAN-EMPTY', 'The server returned an empty execution plan.')
        const tree = normalizeOraclePlan(text)
        return { format: 'text', text, ...(tree === undefined ? {} : { tree }) }
      } catch (error) {
        primaryError = error
        throw error
      } finally {
        // PLAN_TABLE is a real table; clean our own row. Cleanup failure never hides the plan error.
        if (primaryError === undefined || (primaryError as { driverError?: { kind?: string } })?.driverError?.kind !== 'cancelled') {
          try { await ctx.query('DELETE FROM plan_table WHERE statement_id = :1', [statementId]) } catch { /* best effort */ }
        }
      }
    },
  }
}

export function createSessionsFacet(ctx: OracleQueryContext): SessionAdminFacet {
  const serials = new Map<number, number>()
  let workingQuery: 'full' | 'basic' | undefined

  const fullSql = (hasSelf: boolean): string => {
    const columns = 's.sid AS sid, s.serial# AS serial, s.username AS username, s.machine AS machine, s.program AS program, '
      + 's.schemaname AS schemaname, s.status AS status, s.last_call_et AS last_call_et, s.sql_id AS sql_id'
    return `SELECT ${columns} FROM v$session s WHERE s.type = 'USER'${hasSelf ? ' AND s.sid <> :1' : ''} ORDER BY s.last_call_et DESC`
  }
  const basicSql = (hasSelf: boolean): string => {
    const columns = 's.sid AS sid, s.serial# AS serial, s.username AS username, s.machine AS machine, '
      + 's.schemaname AS schemaname, s.status AS status, s.last_call_et AS last_call_et'
    return `SELECT ${columns} FROM v$session s WHERE s.type = 'USER'${hasSelf ? ' AND s.sid <> :1' : ''} ORDER BY s.last_call_et DESC`
  }

  return {
    async list(signal: AbortSignal): Promise<ServerSession[]> {
      const hasSelf = ctx.selfSid !== undefined
      const binds = hasSelf ? [ctx.selfSid] : []
      let rows: OracleRow[]
      if (workingQuery === 'basic') rows = await ctx.query(basicSql(hasSelf), binds, signal)
      else {
        try {
          rows = await ctx.query(fullSql(hasSelf), binds, signal)
          workingQuery = 'full'
        } catch (error) {
          if (workingQuery === 'full' || !isUnknownIdentifierError(error)) throw error
          rows = await ctx.query(basicSql(hasSelf), binds, signal)
          workingQuery = 'basic'
        }
      }
      serials.clear()
      const sessions: ServerSession[] = rows.map((row) => {
        const sid = countOf(rowValue(row, 'SID')) ?? 0
        const serial = countOf(rowValue(row, 'SERIAL'))
        if (serial !== undefined) serials.set(sid, serial)
        return {
          id: sid,
          ...(textOf(rowValue(row, 'USERNAME')) === undefined ? {} : { user: String(rowValue(row, 'USERNAME')) }),
          ...(textOf(rowValue(row, 'MACHINE')) === undefined ? {} : { host: String(rowValue(row, 'MACHINE')) }),
          namespace: textOf(rowValue(row, 'SCHEMANAME')) ?? null,
          ...(textOf(rowValue(row, 'PROGRAM')) === undefined ? {} : { command: String(rowValue(row, 'PROGRAM')) }),
          state: textOf(rowValue(row, 'STATUS')) ?? null,
          ...(countOf(rowValue(row, 'LAST_CALL_ET')) === undefined ? {} : { elapsedSeconds: countOf(rowValue(row, 'LAST_CALL_ET'))! }),
          statement: null,
          ...(ctx.selfSid !== undefined && sid === ctx.selfSid ? { self: true } : {}),
        }
      })
      // SQL text is optional: V$SQL may be invisible even when V$SESSION is readable.
      const ids = [...new Set(rows.map((row) => textOf(rowValue(row, 'SQL_ID'))).filter((value): value is string => value !== undefined))]
      if (ids.length > 0) {
        try {
          const placeholders = ids.map((_, index) => `:${index + 1}`).join(', ')
          const textRows = await ctx.query(`SELECT sql_id, MIN(sql_text) AS sql_text FROM v$sql WHERE sql_id IN (${placeholders}) GROUP BY sql_id`, ids, signal)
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
    async kill(id: string | number, signal: AbortSignal): Promise<void> {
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
