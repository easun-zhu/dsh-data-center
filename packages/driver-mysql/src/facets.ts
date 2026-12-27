/**
 * MySQL product knowledge that does not need a `mysql2` connection (design: docs/JDBC驱动接入设计
 * §6.7, §8.1): the catalog, planner and session-admin facets, parameterised over a plain
 * `run(sql, values, signal) → rows` callback. The native `MysqlSession` passes its own prepared
 * statement runner (behaviour is unchanged); the JDBC pack passes the bridge's `query` frame, so
 * a `jdbc:mysql` connection browses, explains and administers sessions exactly like the native pack.
 *
 * Nothing here imports `mysql2`: this is the `@dsh-data-center/driver-mysql/knowledge` entry.
 */
import type {
  CatalogFacet, CatalogObjectsOptions, CatalogRoutinesOptions, ExplainOptions, PlannerFacet, SessionAdminFacet, SessionKillOptions,
} from '@dsh-data-center/driver-sdk/runtime'
import { deriveRowIdentity, groupRows } from '@dsh-data-center/driver-sdk/runtime'
import type {
  ColumnMetadata, ForeignKeyInfo, IndexColumn, IndexInfo, NamespaceInfo, ObjectDescription, ObjectInfo, ObjectKind, ObjectRef, PlanOutcome,
  RoutineInfo, RoutineKind, RoutineSource, RowIdentity, ServerSession, UniqueKeyCandidate,
} from '@dsh-data-center/driver-sdk/wire'
import { catalogColumnBounds, isGeneratedExtra, logicalTypeForDataType, valueCodec } from './codec.ts'
import { quoteIdentifier } from './dialect.ts'
import {
  DriverFault, errorCode, errorErrno, isConnectionFatal, isDriverError, isIntrospectionUnavailable,
} from './errors.ts'
import { analyzeOutcome, planOutcomeFromLegacyTable, planOutcomeFromText } from './planner.ts'

export type ObjectRow = Record<string, unknown>

/**
 * One read through the product: `sql` with optional `?` binds. The native session answers object
 * rows from its prepared-statement runner; the JDBC adapter maps the bridge's `{columns, rows}`
 * reply to the same shape. Errors keep the backend's native classification (mysql2 error or a
 * JDBC-side `DriverError`).
 */
export type MysqlQueryRunner = (
  sql: string, values: readonly unknown[] | undefined, signal: AbortSignal | undefined,
) => Promise<readonly ObjectRow[]>

export function textField(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
  return text === '' ? undefined : text
}

export function numberOf(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function intLimit(value: number, minimum: number): number {
  if (!Number.isFinite(value)) return minimum
  return Math.min(Math.max(minimum, Math.trunc(value)), Number.MAX_SAFE_INTEGER - 1)
}

/** `information_schema.STATISTICS` rows → indexes; `SEQ_IN_INDEX` is the column position (1-based), `COLLATION` the sort order. */
export function foldIndexes(rows: readonly ObjectRow[]): IndexInfo[] {
  const indexes: IndexInfo[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(row.name ?? ''))) {
    const method = textField(parts[0]?.indexType) ?? ''
    const upper = method.toUpperCase()
    let kind: IndexInfo['kind']
    if (name === 'PRIMARY') kind = 'primary'
    else if (upper.includes('FULLTEXT')) kind = 'fulltext'
    else if (upper.includes('SPATIAL') || upper.includes('RTREE')) kind = 'spatial'
    else if (Number(parts[0]?.nonUnique) === 0) kind = 'unique'
    else kind = 'nonUnique'
    const columns: IndexColumn[] = []
    parts.forEach((row, index) => {
      const column = textField(row.expression) ?? textField(row.columnName)
      if (column === undefined) return
      // `A` / `D` is the server's sort order; HASH indexes and expression-only entries carry none, so `direction` stays absent.
      const collation = textField(row.collation)?.toUpperCase()
      const direction = collation === 'A' ? 'asc' : collation === 'D' ? 'desc' : undefined
      columns.push({ name: column, position: numberOf(row.seq) ?? index + 1, ...(direction === undefined ? {} : { direction }) })
    })
    indexes.push({
      name, kind, columns,
      ...(parts.some((row) => row.subPart !== null && row.subPart !== undefined) ? { partial: true } : {}),
      ...(method === '' ? {} : { method }),
    })
  }
  indexes.sort((a, b) => Number(b.kind === 'primary') - Number(a.kind === 'primary') || a.name.localeCompare(b.name))
  return indexes
}

/** Referential actions are reported as the server spells them, except the default `NO ACTION`, which is omitted. */
function referentialAction(rule: string | undefined): string | undefined {
  if (rule === undefined) return undefined
  const upper = rule.toUpperCase()
  return upper === 'NO ACTION' ? undefined : upper
}

export function foldForeignKeys(rows: readonly ObjectRow[], rules: ReadonlyMap<string, { readonly onDelete?: string; readonly onUpdate?: string }> = new Map()): ForeignKeyInfo[] {
  const keys: ForeignKeyInfo[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(row.name ?? ''))) {
    const schema = textField(parts[0]?.refSchema)
    const onDelete = referentialAction(rules.get(name)?.onDelete)
    const onUpdate = referentialAction(rules.get(name)?.onUpdate)
    keys.push({
      name,
      columns: parts.flatMap((row) => textField(row.columnName) ?? []),
      references: {
        namespace: schema === undefined ? [] : [schema], table: String(parts[0]?.refTable ?? ''),
        columns: parts.flatMap((row) => textField(row.refColumn) ?? []),
      },
      ...(onDelete === undefined ? {} : { onDelete }),
      ...(onUpdate === undefined ? {} : { onUpdate }),
    })
  }
  return keys
}

export function rowIdentityOf(indexes: readonly IndexInfo[], columns: readonly ColumnMetadata[]): RowIdentity {
  return deriveRowIdentity(indexes, columns).rowIdentity
}

/** Non-primary UNIQUE indexes that are complete, NOT NULL and therefore valid row-locator candidates. */
export function uniqueKeyCandidatesOf(indexes: readonly IndexInfo[], columns: readonly ColumnMetadata[]): UniqueKeyCandidate[] {
  return [...deriveRowIdentity(indexes, columns).rowIdentityCandidates]
}

function pickCreateSql(row: ObjectRow | undefined): string | undefined {
  if (row === undefined) return undefined
  for (const [key, value] of Object.entries(row)) {
    if (/^create\s/i.test(key.trim()) && typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/** SHOW CREATE PROCEDURE/FUNCTION names its source column after the routine kind; take the value, not the label. */
function pickRoutineSource(row: ObjectRow | undefined): string | undefined {
  const direct = pickCreateSql(row)
  if (direct !== undefined) return direct
  if (row === undefined) return undefined
  for (const value of Object.values(row)) {
    if (typeof value === 'string' && /^\s*CREATE\b/i.test(value)) return value
  }
  return undefined
}

function objectKindOf(type: string): ObjectKind {
  const upper = type.toUpperCase()
  if (upper.includes('VIEW')) return 'view'
  if (upper === 'SEQUENCE') return 'sequence'
  if (upper === 'BASE TABLE' || upper === 'TABLE') return 'table'
  return 'other'
}

function searchKindOf(value: string): ObjectKind {
  switch (value.toLowerCase()) {
    case 'view': return 'view'
    case 'procedure': return 'procedure'
    case 'function': return 'function'
    case 'trigger': return 'trigger'
    default: return 'table'
  }
}

function likePattern(text: string): string {
  return `%${text.replace(/[!%_]/g, (character) => `!${character}`)}%`
}

/**
 * A MySQL error, from mysql2 (symbolic `code`, numeric `errno`) or from the JDBC bridge (a numeric
 * `errno` attached to the classified fault): either fact identifies the server's code.
 */
function isMysqlError(error: unknown, code: string, errno: number): boolean {
  return errorCode(error) === code || errorErrno(error) === errno
}

function isExplainFormatUnsupported(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  if (code === 'ER_NOT_SUPPORTED_YET' || code === 'ER_PARSE_ERROR' || code === 'ER_SYNTAX_ERROR' || code === 'ER_WRONG_USAGE' || code === 'ER_UNKNOWN_ERROR') return true
  const errno = errorErrno(error)
  if (errno === 1235 || errno === 1064 || errno === 1149 || errno === 1221 || errno === 1105) return true
  if (isDriverError(error)) return error.kind === 'unsupported'
  return false
}

/** `ref.name` as `name` or `name(signature)`: the identifier and, when given, the argument-type list. */
export function parseRoutineRef(name: string): { readonly name: string; readonly signature?: string } {
  const match = /^([\p{L}_][\p{L}\p{N}_$]*?)\s*(?:\((.*)\))?$/su.exec(name.trim())
  if (match === null) return { name: name.trim() }
  const signature = match[2]
  return { name: match[1]!, ...(signature === undefined ? {} : { signature }) }
}

/** A signature (`(int, VARCHAR(10))` or `int, varchar(10)`) in a form two spellings of the same types share: lower-case, no blanks around commas and parentheses, no back-ticks, no outer parentheses. */
export function normalizeSignature(signature: string): string {
  const body = signature.trim().replace(/^\((.*)\)$/s, '$1')
  return body.split(',').map((part) => part.trim().toLowerCase().replace(/`/g, '').replace(/\s+/g, ' ').replace(/\s*\(\s*/g, '(').replace(/\s*\)\s*/g, ')').replace(/\s*,\s*/g, ',')).filter((part) => part !== '').join(',')
}

/** `information_schema.PARAMETERS` rows of one routine → `(int, varchar(10))`; the function's return value (ordinal 0) is not an argument. */
export function signatureOfParameters(rows: readonly ObjectRow[]): string | undefined {
  const types = rows
    .filter((row) => numberOf(row.ordinal) !== 0)
    .sort((a, b) => (numberOf(a.ordinal) ?? 0) - (numberOf(b.ordinal) ?? 0))
    .map((row) => normalizeSignature(textField(row.dtd) ?? ''))
    .filter((type) => type !== '')
  return types.length === 0 ? undefined : `(${types.join(', ')})`
}

export interface MysqlCatalogOptions {
  /** The database a namespace-less call falls back to (the connection's configured database). */
  readonly defaultDatabase?: string
  /** Native session: fails on a closed connection before reading state. */
  readonly assertOpen?: () => void
  /**
   * Probe state shared with the native session: `probe()` already checked whether
   * `information_schema.ROUTINES` is readable. `false` keeps `search` from joining the routines
   * query again after it failed once (the JDBC adapter uses its own probe-free state).
   */
  readonly routinesState?: { value: boolean | undefined }
}

/**
 * The catalog facet: `information_schema` queries for namespaces, objects, columns, indexes,
 * foreign keys, check constraints, triggers, routines and DDL. All names, patterns and limits are
 * bound; only fixed SQL text is concatenated.
 */
export function createCatalogFacet(run: MysqlQueryRunner, options: MysqlCatalogOptions = {}): CatalogFacet {
  const defaultDatabase = options.defaultDatabase === '' ? undefined : options.defaultDatabase
  const assertOpen = options.assertOpen ?? (() => undefined)
  const routinesState = options.routinesState ?? { value: undefined }

  function databaseFor(namespace: readonly string[]): string {
    if (namespace.length > 1) throw new DriverFault('protocol', 'MySQL object names have one namespace level: the database.', { driverCode: 'DC_INVALID_NAMESPACE' })
    const candidate = namespace[0]
    const database = typeof candidate === 'string' && candidate !== '' ? candidate : defaultDatabase
    if (database === undefined || database === '') throw new DriverFault('protocol', 'A database namespace is required.', { driverCode: 'DC_INVALID_NAMESPACE' })
    return database
  }

  /** Runs a catalog query and answers an empty list when the server has no such view or column (older versions, OceanBase). */
  async function optionalRows(sql: string, values: readonly unknown[], signal: AbortSignal): Promise<readonly ObjectRow[]> {
    try {
      return await run(sql, values, signal)
    } catch (error) {
      if (signal.aborted || isConnectionFatal(error) || !isIntrospectionUnavailable(error)) throw error
      return []
    }
  }

  async function assertSequenceExists(database: string, name: string, signal: AbortSignal): Promise<void> {
    const sequenceRows = await optionalRows(
      'SELECT SEQUENCE_NAME AS name FROM information_schema.SEQUENCES WHERE SEQUENCE_SCHEMA = ? AND SEQUENCE_NAME = ?',
      [database, name], signal,
    )
    if (sequenceRows.length > 0) return
    // MariaDB always also lists a sequence in TABLES with TABLE_TYPE = 'SEQUENCE'. Use that when
    // the SEQUENCES view is unavailable or named it differently.
    const tableRows = await optionalRows(
      "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'SEQUENCE'",
      [database, name], signal,
    )
    if (tableRows.length === 0) {
      throw new DriverFault('not-found', `Sequence "${name}" was not found in database "${database}", or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
    }
  }

  async function showCreate(kind: 'SEQUENCE', database: string, name: string, signal: AbortSignal): Promise<string> {
    const rows = await run(
      `SHOW CREATE ${kind} ${quoteIdentifier(database)}.${quoteIdentifier(name)}`, undefined, signal,
    )
    const ddl = pickCreateSql(rows[0])
    if (ddl === undefined) throw new DriverFault('unsupported', `The server returned no DDL for "${name}".`, { driverCode: 'DC_DDL_UNAVAILABLE' })
    return ddl
  }

  async function triggerDdl(database: string, name: string, signal: AbortSignal): Promise<string> {
    const rows = await run(
      'SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event, EVENT_OBJECT_TABLE AS tableName, ACTION_STATEMENT AS statement '
      + 'FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ?',
      [database, name], signal,
    )
    const row = rows[0]
    if (row === undefined) {
      throw new DriverFault('not-found', `Trigger "${name}" was not found in database "${database}", or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
    }
    try {
      const showRows = await run(
        `SHOW CREATE TRIGGER ${quoteIdentifier(database)}.${quoteIdentifier(name)}`, undefined, signal,
      )
      const ddl = pickRoutineSource(showRows[0])
      if (ddl !== undefined) return ddl
    } catch (error) {
      if (signal.aborted || isConnectionFatal(error)) throw error
      if (!isMysqlError(error, 'ER_PARSE_ERROR', 1064) && !isMysqlError(error, 'ER_SYNTAX_ERROR', 1149) && !isMysqlError(error, 'ER_NOT_SUPPORTED_YET', 1235) && !isMysqlError(error, 'ER_WRONG_USAGE', 1221)) throw error
    }
    // Older servers without SHOW CREATE TRIGGER: rebuild the executable statement from I_S.
    const timing = textField(row.timing)
    const event = textField(row.event)
    const table = textField(row.tableName)
    const statement = textField(row.statement)
    if (timing === undefined || event === undefined || table === undefined || statement === undefined) {
      throw new DriverFault('unsupported', `The server returned no DDL for trigger "${name}".`, { driverCode: 'DC_DDL_UNAVAILABLE' })
    }
    return `CREATE ${timing} ${event} ON ${quoteIdentifier(database)}.${quoteIdentifier(table)} FOR EACH ROW ${statement}`
  }

  /** The routines named `name` (case-insensitively like the server resolves them), with the kind the caller asked for when given. */
  async function findRoutines(database: string, name: string, kind: RoutineKind | undefined, signal: AbortSignal): Promise<{ name: string; kind: RoutineKind }[]> {
    const rows = await run(
      'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND LOWER(ROUTINE_NAME) = LOWER(?) ORDER BY ROUTINE_TYPE',
      [database, name], signal,
    )
    return rows.flatMap((row): { name: string; kind: RoutineKind }[] => {
      const found: RoutineKind = String(row.type ?? '').toUpperCase() === 'PROCEDURE' ? 'procedure' : 'function'
      if (kind !== undefined && kind !== found) return []
      return [{ name: String(row.name), kind: found }]
    })
  }

  return {
    async namespaces(signal: AbortSignal): Promise<NamespaceInfo[]> {
      const rows = await run('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME', undefined, signal)
      return rows.map((row) => {
        const name = String(row.name)
        return defaultDatabase === name ? { path: [name], isDefault: true } : { path: [name] }
      })
    },

    async objects(namespace: readonly string[], options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> {
      const database = databaseFor(namespace)
      const kinds = options.kinds
      const wanted = (kind: ObjectKind): boolean => kinds === undefined || kinds.includes(kind)
      const objects: ObjectInfo[] = []
      const sequenceNamesFromTables: string[] = []
      if (wanted('table') || wanted('view') || wanted('other')) {
        const rows = await run(
          'SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS rowsEstimate, TABLE_COMMENT AS comment '
          + 'FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
          [database], signal,
        )
        for (const row of rows) {
          const comment = row.comment === null || row.comment === undefined ? '' : String(row.comment)
          const estimate = row.rowsEstimate === null || row.rowsEstimate === undefined ? undefined : Number(row.rowsEstimate)
          // MariaDB lists sequences in TABLES with TABLE_TYPE='SEQUENCE'. They belong to the
          // sequence branch below; emitting them here as `other` would duplicate the object.
          if (String(row.type ?? '').toUpperCase() === 'SEQUENCE') {
            sequenceNamesFromTables.push(String(row.name))
            continue
          }
          const kind = objectKindOf(String(row.type ?? ''))
          if (!wanted(kind)) continue
          objects.push({
            name: String(row.name), kind, schema: database,
            ...(comment === '' ? {} : { comment }),
            ...(estimate !== undefined && Number.isFinite(estimate) && estimate >= 0 ? { rowsEstimate: estimate } : {}),
          })
        }
      }
      if (wanted('trigger')) {
        // `table` is a reserved word on MySQL 8: the alias is spelled out and mapped back below.
        const rows = await optionalRows(
          'SELECT TRIGGER_NAME AS name, EVENT_MANIPULATION AS event, ACTION_TIMING AS timing, EVENT_OBJECT_TABLE AS tableName '
          + 'FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME',
          [database], signal,
        )
        for (const row of rows) {
          objects.push({
            name: String(row.name), kind: 'trigger', schema: database,
            details: { event: textField(row.event) ?? '', timing: textField(row.timing) ?? '', table: textField(row.tableName) ?? '' },
          })
        }
      }
      if (wanted('sequence')) {
        // MariaDB only; MySQL and OceanBase answer "no such table", which is an empty list here.
        // Current MariaDB spells the column CYCLE_OPTION; older builds may only have CYCLE.
        const sequenceSql = (cycleColumn: string): string =>
          `SELECT SEQUENCE_NAME AS name, START_VALUE AS \`start\`, INCREMENT AS \`increment\`, MINIMUM_VALUE AS minValue, MAXIMUM_VALUE AS maxValue, ${cycleColumn} AS \`cycle\` `
          + 'FROM information_schema.SEQUENCES WHERE SEQUENCE_SCHEMA = ? ORDER BY SEQUENCE_NAME'
        let rows: readonly ObjectRow[] = []
        try {
          rows = await run(sequenceSql('CYCLE_OPTION'), [database], signal)
        } catch (error) {
          if (signal.aborted || isConnectionFatal(error)) throw error
          if (isMysqlError(error, 'ER_BAD_FIELD_ERROR', 1054)) {
            try { rows = await run(sequenceSql('CYCLE'), [database], signal) }
            catch (nested) {
              if (!isIntrospectionUnavailable(nested)) throw nested
              rows = []
            }
          } else if (isIntrospectionUnavailable(error)) rows = []
          else throw error
        }
        for (const row of rows) {
          objects.push({
            name: String(row.name), kind: 'sequence', schema: database,
            details: {
              start: numberOf(row.start) ?? 1, increment: numberOf(row.increment) ?? 1,
              ...(numberOf(row.minValue) === undefined ? {} : { minValue: numberOf(row.minValue) }),
              ...(numberOf(row.maxValue) === undefined ? {} : { maxValue: numberOf(row.maxValue) }),
              cycle: /^(?:1|true|yes)$/i.test(String(row.cycle ?? '')),
            },
          })
        }
        const described = new Set(rows.map((row) => String(row.name)))
        for (const name of sequenceNamesFromTables) {
          if (!described.has(name)) objects.push({ name, kind: 'sequence', schema: database })
        }
      }
      return objects
    },

    async describe(ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription> {
      assertOpen()
      const database = databaseFor(ref.namespace)
      const name = ref.name
      if (ref.kind === 'trigger') {
        const rows = await run(
          'SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event '
          + 'FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ?',
          [database, name], signal,
        )
        const row = rows[0]
        if (row === undefined) {
          throw new DriverFault('not-found', `Trigger "${name}" was not found in database "${database}", or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
        }
        return {
          ref: { namespace: [database], name, kind: 'trigger' }, kind: 'trigger',
          columns: [], indexes: [], foreignKeys: [], rowIdentity: { columns: [], kind: 'none' },
          checkConstraints: [], triggers: [{ name, timing: textField(row.timing) ?? '', event: textField(row.event) ?? '' }],
        }
      }
      if (ref.kind === 'sequence') {
        await assertSequenceExists(database, name, signal)
        return {
          ref: { namespace: [database], name, kind: 'sequence' }, kind: 'sequence',
          columns: [], indexes: [], foreignKeys: [], rowIdentity: { columns: [], kind: 'none' },
          checkConstraints: [], triggers: [],
        }
      }
      const headRows = await run(
        'SELECT TABLE_TYPE AS type, TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [database, name], signal,
      )
      const head = headRows[0]
      if (head === undefined) {
        throw new DriverFault('not-found', `Table "${name}" was not found in database "${database}", or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
      }
      const kind = objectKindOf(String(head.type ?? ''))
      const columnRows = await run(
        'SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable, COLUMN_TYPE AS columnType, DATA_TYPE AS dataType, EXTRA AS extra, '
        + 'COLUMN_DEFAULT AS defaultValue, COLUMN_COMMENT AS comment, NUMERIC_PRECISION AS numericPrecision, NUMERIC_SCALE AS numericScale, '
        + 'CHARACTER_MAXIMUM_LENGTH AS charMaxLength, DATETIME_PRECISION AS datetimePrecision '
        + 'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
        [database, name], signal,
      )
      const columns: ColumnMetadata[] = columnRows.map((row, ordinal) => {
        const dataType = String(row.dataType ?? '').toLowerCase()
        const columnType = String(row.columnType ?? dataType)
        const extra = String(row.extra ?? '')
        const generated = isGeneratedExtra(extra)
        const logicalType = logicalTypeForDataType(dataType, columnType)
        const defaultValue = row.defaultValue === null || row.defaultValue === undefined ? undefined : String(row.defaultValue)
        const comment = textField(row.comment)
        return {
          name: String(row.name),
          ordinal,
          nativeType: columnType,
          logicalType,
          nullable: String(row.nullable ?? '').toUpperCase() === 'YES',
          editable: !generated && logicalType !== 'unknown',
          generated,
          identity: /auto_increment/i.test(extra),
          ...catalogColumnBounds(dataType, columnType, row.numericPrecision, row.numericScale, row.charMaxLength, row.datetimePrecision),
          ...(defaultValue === undefined ? {} : { defaultValue }),
          ...(comment === undefined ? {} : { comment }),
        }
      })

      const indexBase = 'SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS columnName, '
        + 'INDEX_TYPE AS indexType, SUB_PART AS subPart'
      const indexTail = ' FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX'
      let indexRows: readonly ObjectRow[]
      try {
        indexRows = await run(`${indexBase}, EXPRESSION AS expression, COLLATION AS collation${indexTail}`, [database, name], signal)
      } catch (error) {
        if (!isMysqlError(error, 'ER_BAD_FIELD_ERROR', 1054) && !isMysqlError(error, 'ER_BAD_TABLE_ERROR', 1051) && !isMysqlError(error, 'ER_NO_SUCH_TABLE', 1146)) throw error
        try {
          indexRows = await run(`${indexBase}, COLLATION AS collation${indexTail}`, [database, name], signal)
        } catch (nested) {
          if (!isMysqlError(nested, 'ER_BAD_FIELD_ERROR', 1054)) throw nested
          indexRows = await run(`${indexBase}${indexTail}`, [database, name], signal)
        }
      }
      const indexes = foldIndexes(indexRows)

      const foreignRows = await run(
        'SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS columnName, ORDINAL_POSITION AS ordinal, REFERENCED_TABLE_SCHEMA AS refSchema, '
        + 'REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refColumn FROM information_schema.KEY_COLUMN_USAGE '
        + 'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
        [database, name], signal,
      )
      const rules = new Map<string, { onDelete?: string; onUpdate?: string }>()
      for (const row of await optionalRows(
        'SELECT CONSTRAINT_NAME AS name, DELETE_RULE AS onDelete, UPDATE_RULE AS onUpdate FROM information_schema.REFERENTIAL_CONSTRAINTS '
        + 'WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?',
        [database, name], signal,
      )) {
        rules.set(String(row.name), { onDelete: textField(row.onDelete)?.toUpperCase(), onUpdate: textField(row.onUpdate)?.toUpperCase() })
      }
      const foreignKeys = foldForeignKeys(foreignRows, rules)
      const { rowIdentity, rowIdentityCandidates } = deriveRowIdentity(indexes, columns)

      // CHECK constraints need 8.0.16+ (MariaDB 10.3+); triggers are standard. Both are empty where the server lacks the view.
      const checkRows = await optionalRows(
        'SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS expression FROM information_schema.TABLE_CONSTRAINTS tc '
        + 'JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME '
        + 'WHERE tc.CONSTRAINT_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = \'CHECK\' ORDER BY tc.CONSTRAINT_NAME',
        [database, name], signal,
      )
      const checkConstraints = checkRows.flatMap((row): { name: string; expression: string }[] => {
        const constraint = textField(row.name)
        const expression = textField(row.expression)
        return constraint === undefined || expression === undefined ? [] : [{ name: constraint, expression: `CHECK ${expression}` }]
      })
      const triggerRows = await optionalRows(
        'SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event FROM information_schema.TRIGGERS '
        + 'WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME',
        [database, name], signal,
      )
      const triggers = triggerRows.flatMap((row): { name: string; timing: string; event: string }[] => {
        const triggerName = textField(row.name)
        return triggerName === undefined ? [] : [{ name: triggerName, timing: textField(row.timing) ?? '', event: textField(row.event) ?? '' }]
      })
      const comment = kind === 'table' ? textField(head.comment) : undefined
      return {
        ref: { namespace: [database], name, kind },
        kind, columns, indexes, foreignKeys, rowIdentity,
        ...(rowIdentityCandidates.length === 0 ? {} : { rowIdentityCandidates }),
        checkConstraints, triggers,
        ...(comment === undefined ? {} : { comment }),
      }
    },

    async ddl(ref: ObjectRef, signal: AbortSignal): Promise<string> {
      const database = databaseFor(ref.namespace)
      if (ref.kind === 'trigger') return await triggerDdl(database, ref.name, signal)
      if (ref.kind === 'sequence') {
        await assertSequenceExists(database, ref.name, signal)
        return await showCreate('SEQUENCE', database, ref.name, signal)
      }
      const typeRows = await run(
        'SELECT TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [database, ref.name], signal,
      )
      if (typeRows[0] === undefined) {
        throw new DriverFault('not-found', `Table "${ref.name}" was not found in database "${database}", or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
      }
      const view = ref.kind === 'view' || String(typeRows[0]!.type ?? '').toUpperCase().includes('VIEW')
      const rows = await run(
        `SHOW CREATE ${view ? 'VIEW' : 'TABLE'} ${quoteIdentifier(database)}.${quoteIdentifier(ref.name)}`, undefined, signal,
      )
      const ddl = pickCreateSql(rows[0])
      if (ddl === undefined) throw new DriverFault('unsupported', `The server returned no DDL for "${ref.name}".`, { driverCode: 'DC_DDL_UNAVAILABLE' })
      return ddl
    },

    /** Routines with their argument signature (`(int, varchar(10))`) when `information_schema.PARAMETERS` is readable. */
    async routines(namespace: readonly string[], options: CatalogRoutinesOptions, signal: AbortSignal): Promise<RoutineInfo[]> {
      const database = databaseFor(namespace)
      const rows = await run(
        'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_TYPE, ROUTINE_NAME',
        [database], signal,
      )
      const parameterRows = await optionalRows(
        'SELECT SPECIFIC_NAME AS name, ORDINAL_POSITION AS ordinal, DTD_IDENTIFIER AS dtd FROM information_schema.PARAMETERS '
        + 'WHERE SPECIFIC_SCHEMA = ? ORDER BY SPECIFIC_NAME, ORDINAL_POSITION',
        [database], signal,
      )
      const parameters = groupRows(parameterRows, (row) => String(row.name ?? '').toLowerCase())
      return rows.flatMap((row): RoutineInfo[] => {
        const kind: RoutineKind = String(row.type ?? '').toUpperCase() === 'PROCEDURE' ? 'procedure' : 'function'
        // MySQL has procedures and functions only; packages are refused by the filter, never invented.
        if (options.kinds !== undefined && !options.kinds.includes(kind)) return []
        const signature = signatureOfParameters(parameters.get(String(row.name ?? '').toLowerCase()) ?? [])
        return [{ namespace: [database], name: String(row.name), kind, ...(signature === undefined ? {} : { signature }) }]
      })
    },

    /**
     * `SHOW CREATE PROCEDURE / FUNCTION` for `name` or `name(signature)` (the signature is compared after
     * normalising case and blanks). A missing routine is `not-found`; one that exists under another signature
     * is `not-found` too, with the real signature in the message.
     */
    async routineSource(ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource> {
      const database = databaseFor(ref.namespace)
      const parsed = parseRoutineRef(ref.name)
      const kind: RoutineKind | undefined = ref.kind === 'procedure' || ref.kind === 'function' ? ref.kind : undefined
      const candidates = await findRoutines(database, parsed.name, kind, signal)
      if (candidates.length === 0) {
        throw new DriverFault('not-found', `Routine "${parsed.name}" was not found in database "${database}".`, { driverCode: 'DC_ROUTINE_NOT_FOUND' })
      }
      let chosen: { name: string; kind: RoutineKind; signature?: string } | undefined
      if (parsed.signature === undefined) {
        if (candidates.length > 1) {
          throw new DriverFault('not-found', `Routine "${parsed.name}" exists as ${candidates.map((candidate) => candidate.kind).join(' and ')}; name the kind.`, { driverCode: 'DC_ROUTINE_AMBIGUOUS' })
        }
        chosen = candidates[0]
      } else {
        const wanted = normalizeSignature(parsed.signature)
        const parameterRows = await optionalRows(
          'SELECT SPECIFIC_NAME AS name, ORDINAL_POSITION AS ordinal, DTD_IDENTIFIER AS dtd FROM information_schema.PARAMETERS '
          + 'WHERE SPECIFIC_SCHEMA = ? AND LOWER(SPECIFIC_NAME) = LOWER(?) ORDER BY SPECIFIC_NAME, ORDINAL_POSITION',
          [database, parsed.name], signal,
        )
        const parameters = groupRows(parameterRows, (row) => String(row.name ?? '').toLowerCase())
        const signatures = candidates.map((candidate) => ({ ...candidate, signature: signatureOfParameters(parameters.get(candidate.name.toLowerCase()) ?? []) }))
        chosen = signatures.find((candidate) => candidate.signature !== undefined && normalizeSignature(candidate.signature) === wanted)
        if (chosen === undefined) {
          const real = signatures.map((candidate) => `${candidate.name}${candidate.signature ?? '()'}`)
          throw new DriverFault('not-found', `Routine "${parsed.name}" has no signature (${parsed.signature.trim()}); it is ${real.join(', ')}.`, { driverCode: 'DC_ROUTINE_NOT_FOUND' })
        }
      }
      const rows = await run(
        `SHOW CREATE ${chosen.kind.toUpperCase()} ${quoteIdentifier(database)}.${quoteIdentifier(chosen.name)}`, undefined, signal,
      )
      const source = pickRoutineSource(rows[0])
      if (source === undefined) {
        throw new DriverFault('permission', `The server returned no source for ${chosen.kind} "${chosen.name}". The account needs SHOW_ROUTINE (or SELECT on mysql.proc).`, { driverCode: 'DC_ROUTINE_SOURCE_UNAVAILABLE' })
      }
      return {
        ref: { namespace: [database], name: parsed.signature === undefined ? chosen.name : `${chosen.name}${chosen.signature ?? '()'}`, kind: chosen.kind },
        source,
      }
    },

    async search(text: string, namespace: readonly string[] | undefined, limit: number, options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> {
      assertOpen()
      const max = intLimit(limit, 0)
      if (max === 0) return []
      const kinds = options.kinds
      const pattern = likePattern(text)
      const database = namespace !== undefined && namespace.length > 0 ? databaseFor(namespace) : undefined
      const wants = (kind: ObjectKind): boolean => kinds === undefined || kinds.includes(kind)
      const tableWanted = wants('table') || wants('view')
      const procedureWanted = wants('procedure')
      const functionWanted = wants('function')
      const triggersWanted = wants('trigger')
      if (!tableWanted && !procedureWanted && !functionWanted && !triggersWanted) return []
      const predicate = (column: string): { sql: string; values: unknown[] } => database === undefined
        ? { sql: `${column} NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')`, values: [] }
        : { sql: `${column} = ?`, values: [database] }
      const tableFilter = predicate('TABLE_SCHEMA')
      const routineFilter = predicate('ROUTINE_SCHEMA')
      const triggerFilter = predicate('TRIGGER_SCHEMA')
      const tableKindFilter = wants('table') && !wants('view') ? " AND TABLE_TYPE <> 'VIEW'"
        : wants('view') && !wants('table') ? " AND TABLE_TYPE = 'VIEW'" : ''
      const tableSql = `SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS name, IF(TABLE_TYPE = 'VIEW', 'view', 'table') AS kind `
        + `FROM information_schema.TABLES WHERE ${tableFilter.sql} AND TABLE_NAME LIKE ? ESCAPE '!'${tableKindFilter}`
      const tableValues = [...tableFilter.values, pattern]
      const routineTypes = [procedureWanted ? 'PROCEDURE' : '', functionWanted ? 'FUNCTION' : ''].filter((type) => type !== '')
      const routineKindFilter = routineTypes.length === 1 ? ` AND ROUTINE_TYPE = '${routineTypes[0]}'` : ''
      const routineSql = `SELECT ROUTINE_SCHEMA AS schemaName, ROUTINE_NAME AS name, IF(ROUTINE_TYPE = 'PROCEDURE', 'procedure', 'function') AS kind `
        + `FROM information_schema.ROUTINES WHERE ${routineFilter.sql} AND ROUTINE_NAME LIKE ? ESCAPE '!'${routineKindFilter}`
      const routineValues = [...routineFilter.values, pattern]
      const triggerSql = `SELECT TRIGGER_SCHEMA AS schemaName, TRIGGER_NAME AS name, 'trigger' AS kind `
        + `FROM information_schema.TRIGGERS WHERE ${triggerFilter.sql} AND TRIGGER_NAME LIKE ? ESCAPE '!'`
      const triggerValues = [...triggerFilter.values, pattern]
      const searchRows = async (parts: ('routines' | 'triggers')[]): Promise<readonly ObjectRow[]> => {
        const selects: string[] = []
        const values: unknown[] = []
        if (tableWanted) { selects.push(tableSql); values.push(...tableValues) }
        if (parts.includes('routines')) { selects.push(routineSql); values.push(...routineValues) }
        if (parts.includes('triggers')) { selects.push(triggerSql); values.push(...triggerValues) }
        if (selects.length === 0) return []
        const sql = `${selects.join(' UNION ALL ')} ORDER BY name, schemaName LIMIT ?`
        return await run(sql, [...values, max], signal)
      }
      // Routines and triggers are only worth asking for when the filter admits them.
      const includeRoutines = (procedureWanted || functionWanted) && routinesState.value !== false
      const parts: ('routines' | 'triggers')[] = []
      if (includeRoutines) parts.push('routines')
      if (triggersWanted) parts.push('triggers')
      let rows: readonly ObjectRow[]
      try {
        rows = await searchRows(parts)
      } catch (error) {
        if (!includeRoutines || signal.aborted || isConnectionFatal(error) || !isIntrospectionUnavailable(error)) throw error
        routinesState.value = false
        rows = await searchRows(parts.filter((part) => part !== 'routines'))
      }
      return rows.flatMap((row) => {
        const kind = searchKindOf(String(row.kind ?? ''))
        if (kinds !== undefined && !kinds.includes(kind)) return []
        return [{ name: String(row.name), kind, schema: String(row.schemaName ?? '') }]
      })
    },
  }
}

/**
 * The planner facet: `EXPLAIN [FORMAT=JSON]` for the estimated plan and `EXPLAIN ANALYZE` for the
 * measured one. MySQL explains the placeholder SQL itself, so bound values are sent through the
 * prepared-statement protocol; planner tuning flags still have no MySQL spelling. A server
 * without `FORMAT=JSON` answers with the traditional table, which is rendered column-aligned and
 * read into a tree of access types.
 */
export function createPlannerFacet(run: MysqlQueryRunner): PlannerFacet {
  /** Object rows of a plan statement (one object per line of output). */
  async function planRows(sql: string, signal: AbortSignal, values?: readonly unknown[]): Promise<{ readonly columns: string[]; readonly rows: readonly ObjectRow[] }> {
    const rows = await run(sql, values, signal)
    const columns = rows.length === 0 ? [] : Object.keys(rows[0]!)
    return { columns, rows }
  }

  /** The first value of every output row joined by newlines: the one-column shape of `EXPLAIN FORMAT=JSON` and `EXPLAIN ANALYZE`. */
  async function planText(sql: string, signal: AbortSignal, values?: readonly unknown[]): Promise<string> {
    const { rows } = await planRows(sql, signal, values)
    const lines: string[] = []
    for (const row of rows) {
      const first = Object.values(row).find((value) => value !== null && value !== undefined)
      if (first === undefined) continue
      lines.push(typeof first === 'string' ? first : Buffer.isBuffer(first) ? first.toString('utf8') : String(first))
    }
    return lines.join('\n')
  }

  async function explainWithSignal(sql: string, options: ExplainOptions, signal: AbortSignal): Promise<PlanOutcome> {
    const values = options.params === undefined || options.params.length === 0 ? undefined : options.params.map((value) => valueCodec.encode(value))
    if (options.analyze) return analyzeOutcome(await planText(`EXPLAIN ANALYZE ${sql}`, signal, values))
    try {
      return planOutcomeFromText(await planText(`EXPLAIN FORMAT=JSON ${sql}`, signal, values))
    } catch (error) {
      if (signal.aborted || isConnectionFatal(error) || !isExplainFormatUnsupported(error)) throw error
      const table = await planRows(`EXPLAIN ${sql}`, signal, values)
      return planOutcomeFromLegacyTable(table.rows, table.columns)
    }
  }

  return {
    async explain(sql: string, options: ExplainOptions): Promise<PlanOutcome> {
      if (options.verbose === true || options.buffers === true || options.costs === false) {
        throw new DriverFault('unsupported', 'MySQL EXPLAIN does not support verbose, buffers or disabling costs; omit those options.', {
          driverCode: 'DC_EXPLAIN_OPTION_UNSUPPORTED', featureId: options.analyze ? 'planner.analyze' : 'planner.estimated', retryable: false,
        })
      }
      const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.max(1, Math.trunc(options.timeoutMs)) : undefined
      const timeout = new AbortController()
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => timeout.abort(), timeoutMs)
      const signal = timeoutMs === undefined ? options.signal : AbortSignal.any([options.signal, timeout.signal])
      try {
        return await explainWithSignal(sql, options, signal)
      } catch (error) {
        if (timeout.signal.aborted && !options.signal.aborted) {
          throw new DriverFault('timeout', `EXPLAIN exceeded ${timeoutMs} ms.`, {
            driverCode: 'DC_EXPLAIN_TIMEOUT', featureId: options.analyze ? 'planner.analyze' : 'planner.estimated', retryable: true,
          })
        }
        throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}

export interface MysqlSessionAdminOptions {
  /** The connection's own processlist id (marked `self`; it may not be killed from this facet). */
  readonly selfId?: number
  /**
   * Runs `KILL [QUERY] <id>`. The native session dials a second connection (a KILL does not need to
   * share the target's connection); when omitted the runner's own connection is used (JDBC).
   */
  readonly kill?: (id: number, mode: 'cancel' | 'terminate', signal: AbortSignal) => Promise<void>
}

/**
 * `information_schema.PROCESSLIST` for the listing; `STATE` is the wait event. Blockers come from
 * `performance_schema.data_lock_waits` (mapped to processlist ids through `performance_schema.threads`) and
 * are omitted when the account cannot read the performance schema or nobody is waiting.
 */
export function createSessionAdminFacet(run: MysqlQueryRunner, deps: MysqlSessionAdminOptions = {}): SessionAdminFacet {
  /** processlist id → the ids of the sessions holding the locks it waits for; empty when the performance schema is unreadable. */
  async function lockBlockers(signal: AbortSignal): Promise<Map<string, (string | number)[]>> {
    const blockers = new Map<string, (string | number)[]>()
    try {
      const rows = await run(
        'SELECT waiter.PROCESSLIST_ID AS waiter, blocker.PROCESSLIST_ID AS blocker '
        + 'FROM performance_schema.data_lock_waits w '
        + 'JOIN performance_schema.threads waiter ON waiter.THREAD_ID = w.REQUESTING_THREAD_ID '
        + 'JOIN performance_schema.threads blocker ON blocker.THREAD_ID = w.BLOCKING_THREAD_ID '
        + 'WHERE waiter.PROCESSLIST_ID IS NOT NULL AND blocker.PROCESSLIST_ID IS NOT NULL',
        undefined, signal,
      )
      for (const row of rows) {
        const waiter = numberOf(row.waiter)
        const blocker = numberOf(row.blocker)
        if (waiter === undefined || blocker === undefined) continue
        const list = blockers.get(String(waiter)) ?? []
        if (!list.includes(blocker)) list.push(blocker)
        blockers.set(String(waiter), list)
      }
    } catch {
      // No privilege on the performance schema (or an older server): blockers are simply not reported.
    }
    return blockers
  }

  return {
    async list(signal: AbortSignal): Promise<ServerSession[]> {
      const rows = await run(
        'SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS time, STATE AS state, INFO AS info '
        + 'FROM information_schema.PROCESSLIST ORDER BY TIME DESC', undefined, signal,
      )
      const sessions: ServerSession[] = rows.map((row) => {
        const numericId = numberOf(row.id)
        const id: string | number = numericId !== undefined && Number.isSafeInteger(numericId) ? numericId : String(row.id ?? '')
        const state = row.state === null || row.state === undefined ? null : String(row.state)
        return {
          id,
          user: String(row.user ?? ''),
          host: String(row.host ?? ''),
          namespace: row.db === null || row.db === undefined ? null : String(row.db),
          command: String(row.command ?? ''),
          state,
          elapsedSeconds: numberOf(row.time) ?? 0,
          statement: row.info === null || row.info === undefined ? null : String(row.info),
          ...(deps.selfId !== undefined && id === deps.selfId ? { self: true } : {}),
          // An idle connection's STATE is the empty string: no wait to report.
          waitEvent: state === null || state === '' ? null : state,
        }
      })
      if (sessions.some((session) => session.command !== 'Sleep' && session.command !== 'Daemon' && session.command !== '')) {
        const blockers = await lockBlockers(signal)
        if (blockers.size > 0) {
          for (const [index, session] of sessions.entries()) {
            const ids = blockers.get(String(session.id))
            if (ids !== undefined && ids.length > 0) sessions[index] = { ...session, blockedBy: ids }
          }
        }
      }
      return sessions
    },

    /**
     * `cancel` stops the statement of `id` (`KILL QUERY <id>`: the session stays), `terminate` ends the session
     * (`KILL <id>`). The workbench refuses to kill its own session.
     */
    async kill(id: string | number, options: SessionKillOptions, signal: AbortSignal): Promise<void> {
      if (options.mode !== 'cancel' && options.mode !== 'terminate') {
        throw new DriverFault('unsupported', `MySQL session administration cannot "${String(options.mode)}" a session; cancel and terminate are available.`, { featureId: 'session.kill' })
      }
      const numericId = typeof id === 'number' ? id : (/^\d+$/.test(id.trim()) ? Number(id.trim()) : NaN)
      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        throw new DriverFault('protocol', 'A session id must be a positive integer.', { driverCode: 'DC_INVALID_SESSION_ID' })
      }
      if (deps.selfId !== undefined && numericId === deps.selfId) {
        throw new DriverFault('permission', 'The workbench cannot kill its own session through session administration.', { driverCode: 'DC_SELF_KILL' })
      }
      if (deps.kill !== undefined) await deps.kill(numericId, options.mode, signal)
      else await run(options.mode === 'cancel' ? `KILL QUERY ${numericId}` : `KILL ${numericId}`, undefined, signal)
    },
  }
}
