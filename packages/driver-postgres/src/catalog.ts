/**
 * PostgreSQL catalog facets: read-only metadata via parameterised pg_catalog queries. Every name,
 * schema, pattern and limit is bound; only fixed SQL text is concatenated.
 */
import type { CatalogFacet, CatalogObjectsOptions, CatalogRoutinesOptions, DialectRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type {
  CheckConstraintInfo, ColumnMetadata, DriverError, ForeignKeyInfo, IndexColumn, IndexInfo, NamespaceInfo, ObjectDescription, ObjectInfo, ObjectKind,
  JsonObject, ObjectRef, RoutineInfo, RoutineSource, TriggerSummary,
} from '@dsh-data-center/driver-sdk/wire'
import { columnsOf, deriveRowIdentity, groupRows } from '@dsh-data-center/driver-sdk/runtime'
import type { QueryRunner } from './client.ts'
import { logicalTypeForUdtName, parsePgArrayLiteral, typmodBounds } from './codec.ts'
import { makeDriverError } from './errors.ts'

export interface CatalogOptions { readonly defaultNamespace?: readonly string[] }

function text(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  return String(value)
}
function bool(value: unknown): boolean { return value === true || value === 't' || value === 'true' }
function objectKind(value: string): ObjectKind {
  switch (value) {
    case 'view': return 'view'
    case 'materialized-view': return 'materialized-view'
    case 'foreign-table': return 'foreign-table'
    case 'sequence': return 'sequence'
    case 'trigger': return 'trigger'
    case 'type': return 'type'
    case 'procedure': return 'procedure'
    case 'function': return 'function'
    case 'table': return 'table'
    default: return 'other'
  }
}
function relationKind(relkind: string): ObjectKind {
  if (relkind === 'v') return 'view'
  if (relkind === 'm') return 'materialized-view'
  if (relkind === 'f') return 'foreign-table'
  return 'table'
}
function notFound(label: string, candidates?: readonly string[]): DriverError {
  const list = candidates === undefined || candidates.length === 0 ? '' : ` Candidates: ${candidates.join(', ')}.`
  return makeDriverError('not-found', `The object "${label}" was not found, or the account cannot see it.${list}`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
}

/** `options.kinds` as a membership test; undefined means every kind. */
function kindFilter(kinds: readonly string[] | undefined): (kind: string) => boolean {
  if (kinds === undefined) return () => true
  const wanted = new Set<string>(kinds)
  return (kind) => wanted.has(kind)
}

/** Sort direction of one index key from `pg_index.indoption` (bit 0 = DESC); ASC is the default. */
export function indexDirection(indoption: unknown): 'asc' | 'desc' {
  return ((Number(indoption) || 0) & 1) !== 0 ? 'desc' : 'asc'
}

/* -------------------------------------------------------------------------- */
/* pg_trigger.tgtype bits                                                     */
/* -------------------------------------------------------------------------- */

const TG_BEFORE = 2, TG_INSERT = 4, TG_DELETE = 8, TG_UPDATE = 16, TG_TRUNCATE = 32, TG_INSTEAD = 64

/** `BEFORE` / `AFTER` / `INSTEAD OF`, the words pg_get_triggerdef uses. */
export function triggerTiming(tgtype: unknown): string {
  const bits = Number(tgtype) || 0
  if ((bits & TG_INSTEAD) !== 0) return 'INSTEAD OF'
  return (bits & TG_BEFORE) !== 0 ? 'BEFORE' : 'AFTER'
}

/** The firing events joined with ` OR ` (`INSERT OR UPDATE`); `UPDATE` keeps the trigger's column list out. */
export function triggerEvent(tgtype: unknown): string {
  const bits = Number(tgtype) || 0
  const events: string[] = []
  if ((bits & TG_INSERT) !== 0) events.push('INSERT')
  if ((bits & TG_UPDATE) !== 0) events.push('UPDATE')
  if ((bits & TG_DELETE) !== 0) events.push('DELETE')
  if ((bits & TG_TRUNCATE) !== 0) events.push('TRUNCATE')
  return events.join(' OR ')
}

/** `pg_constraint.confdeltype` / `confupdtype` letters as the server spells the action; `a` (NO ACTION, the default) is omitted. */
export function fkAction(letter: unknown): string | undefined {
  switch (text(letter)) {
    case 'c': return 'CASCADE'
    case 'n': return 'SET NULL'
    case 'd': return 'SET DEFAULT'
    case 'r': return 'RESTRICT'
    default: return undefined
  }
}

/** `pg_partitioned_table.partstrat` → `RANGE` / `LIST` / `HASH`. */
export function partitionStrategy(letter: unknown): string {
  switch (text(letter)) {
    case 'r': return 'RANGE'
    case 'l': return 'LIST'
    case 'h': return 'HASH'
    default: return text(letter) ?? ''
  }
}

/** The key expression inside `pg_get_partkeydef`'s output (`RANGE (a, b)` → `a, b`). */
export function partitionKey(definition: unknown): string | undefined {
  const value = text(definition)?.trim()
  if (value === undefined || value === '') return undefined
  const match = /^\S+\s*\((.*)\)\s*$/s.exec(value)
  return (match?.[1] ?? value).trim()
}

/** `ref.name` as `name` or `name(signature)`; a quoted name is unquoted. */
export function parseRoutineName(name: string): { readonly name: string; readonly signature: string | undefined } {
  const match = /^(.*?)\((.*)\)$/s.exec(name.trim())
  if (match === null) return { name: unquote(name.trim()), signature: undefined }
  return { name: unquote(match[1]!.trim()), signature: match[2]!.trim() === '' ? '' : match[2]!.trim() }
}

function unquote(name: string): string {
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) return name.slice(1, -1).replaceAll('""', '"')
  return name
}

const TYPE_NAME_STARTERS: ReadonlySet<string> = new Set(['double', 'character', 'timestamp', 'time', 'bit', 'interval', 'national'])
const ARGUMENT_MODES: ReadonlySet<string> = new Set(['out', 'inout', 'variadic'])

/** One identity argument without its mode word and parameter name: `VARIADIC vals text[]` → `text[]`. */
function argumentType(argument: string): string {
  const words = argument.match(/"[^"]*"|\S+/g) ?? []
  let index = 0
  if (words.length > 0 && ARGUMENT_MODES.has(words[0]!.toLowerCase())) index = 1
  // `a integer` names its parameter; `double precision` and `timestamp without time zone` are multi-word types.
  if (words.length - index > 1 && !TYPE_NAME_STARTERS.has(words[index]!.toLowerCase())) index += 1
  return words.slice(index).join(' ')
}

/**
 * Identity arguments compared loosely: case and whitespace do not matter, parameter names and
 * argument modes are dropped (`f(a INTEGER, b text)` = `f(integer, text)`).
 */
export function normalizeSignature(signature: string): string {
  const arguments_ = signature.trim() === '' ? [] : signature.split(',').map(argumentType)
  return arguments_.map((argument) => argument.toLowerCase().replace(/\s+/g, '')).join(',')
}

const SYSTEM_SCHEMAS = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%' AND n.nspname NOT LIKE 'pg_toast_temp%'"

/** One statement lists every object kind: relations (tables, partitioned, views, matviews, foreign, sequences), triggers and user types. */
const OBJECT_LIST_SQL = 'SELECT hits.name, hits.kind, hits.schema, hits.details, hits.comment, hits.rows_estimate FROM ('
  + 'SELECT c.relname::text AS name, '
  + "CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized-view' WHEN 'f' THEN 'foreign-table' WHEN 'S' THEN 'sequence' ELSE 'table' END::text AS kind, "
  + 'n.nspname::text AS schema, '
  + 'CASE '
  // sequences: type, bounds and the column that owns them (identity / serial)
  + "WHEN c.relkind = 'S' THEN (SELECT jsonb_build_object('dataType', format_type(s.seqtypid, NULL), 'start', s.seqstart, 'increment', s.seqincrement, "
  + "'min', s.seqmin, 'max', s.seqmax, 'cache', s.seqcache, 'cycle', s.seqcycle, "
  + "'ownedBy', (SELECT array_to_string(array_agg(pc.relname || '.' || pa.attname), ',') FROM pg_depend d JOIN pg_class pc ON pc.oid = d.refobjid "
  + "JOIN pg_attribute pa ON pa.attrelid = d.refobjid AND pa.attnum = d.refobjsubid WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid "
  + "AND d.refclassid = 'pg_class'::regclass AND d.refobjsubid > 0)) FROM pg_sequence s WHERE s.seqrelid = c.oid) "
  // partitioned tables: strategy and key
  + "WHEN c.relkind = 'p' THEN (SELECT jsonb_build_object('partition', jsonb_build_object('strategy', CASE pt.partstrat::text WHEN 'r' THEN 'RANGE' WHEN 'l' THEN 'LIST' WHEN 'h' THEN 'HASH' ELSE pt.partstrat::text END, "
  + "'key', regexp_replace(pg_get_partkeydef(pt.partrelid), E'^\\\\S+\\\\s*\\\\((.*)\\\\)$', E'\\\\1'))) FROM pg_partitioned_table pt WHERE pt.partrelid = c.oid) "
  // foreign tables: the foreign server and its options
  + "WHEN c.relkind = 'f' THEN (SELECT jsonb_build_object('server', fs.srvname, 'options', ft.ftoptions) FROM pg_foreign_table ft JOIN pg_foreign_server fs ON fs.oid = ft.ftserver WHERE ft.ftrelid = c.oid) "
  // child partitions / inherited tables
  + "WHEN c.relkind = 'r' THEN (SELECT CASE WHEN count(*) = 0 THEN NULL ELSE jsonb_build_object('isInherited', true, 'parent', min(pc.relname)) END FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent WHERE i.inhrelid = c.oid) "
  + 'ELSE NULL END::text AS details, '
  + "obj_description(c.oid, 'pg_class') AS comment, CASE WHEN c.reltuples >= 0 AND c.relkind <> 'S' THEN c.reltuples::float8 END AS rows_estimate "
  + 'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
  + `WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND ($1::text IS NULL OR n.nspname = $1::text) AND ${SYSTEM_SCHEMAS}`
  + ' UNION ALL '
  + "SELECT t.tgname::text, 'trigger'::text, n.nspname::text, "
  + "jsonb_build_object('table', tc.relname, 'timing', CASE WHEN (t.tgtype & 64) <> 0 THEN 'INSTEAD OF' WHEN (t.tgtype & 2) <> 0 THEN 'BEFORE' ELSE 'AFTER' END, "
  + "'event', array_to_string(ARRAY[CASE WHEN (t.tgtype & 4) <> 0 THEN 'INSERT' END, CASE WHEN (t.tgtype & 16) <> 0 THEN 'UPDATE' END, "
  + "CASE WHEN (t.tgtype & 8) <> 0 THEN 'DELETE' END, CASE WHEN (t.tgtype & 32) <> 0 THEN 'TRUNCATE' END], ' OR '), "
  + "'enabled', CASE t.tgenabled WHEN 'O' THEN 'origin' WHEN 'D' THEN 'disabled' WHEN 'R' THEN 'replica' WHEN 'A' THEN 'always' END, 'function', p.proname)::text, "
  + "obj_description(t.oid, 'pg_trigger'), NULL::float8 "
  + 'FROM pg_trigger t JOIN pg_class tc ON tc.oid = t.tgrelid JOIN pg_namespace n ON n.oid = tc.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid '
  + `WHERE NOT t.tgisinternal AND ($1::text IS NULL OR n.nspname = $1::text) AND ${SYSTEM_SCHEMAS}`
  + ' UNION ALL '
  + "SELECT ty.typname::text, 'type'::text, n.nspname::text, "
  + "jsonb_strip_nulls(jsonb_build_object('type', CASE ty.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' WHEN 'c' THEN 'composite' WHEN 'r' THEN 'range' WHEN 'm' THEN 'multirange' END, "
  + "'base', CASE WHEN ty.typtype = 'd' THEN format_type(ty.typbasetype, ty.typtypmod) END, "
  + "'labels', (SELECT CASE WHEN ty.typtype = 'e' THEN jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) END FROM pg_enum e WHERE e.enumtypid = ty.oid)))::text, "
  + "obj_description(ty.oid, 'pg_type'), NULL::float8 "
  + 'FROM pg_type ty JOIN pg_namespace n ON n.oid = ty.typnamespace '
  + `WHERE ty.typtype IN ('e', 'd', 'c', 'r', 'm') AND NOT EXISTS (SELECT 1 FROM pg_class rc WHERE rc.oid = ty.typrelid AND rc.relkind <> 'c') AND ($1::text IS NULL OR n.nspname = $1::text) AND ${SYSTEM_SCHEMAS}`
  + ') AS hits WHERE ($2::text IS NULL OR hits.name ILIKE $2::text) AND ($4::text[] IS NULL OR hits.kind = ANY($4::text[])) ORDER BY hits.kind, hits.name, hits.schema LIMIT $3::int'

export function createCatalogFacet(run: QueryRunner, dialect: DialectRuntime, options: CatalogOptions = {}): CatalogFacet {
  const schemaOf = (namespace: readonly string[] | undefined): string | null => namespace?.[0] ?? options.defaultNamespace?.[0] ?? null

  const listObjects = async (schema: string | null, pattern: string | null, limit: number | null, kinds: readonly string[] | undefined, signal: AbortSignal): Promise<ObjectInfo[]> => {
    const rows = (await run.query(OBJECT_LIST_SQL, [schema, pattern, limit, kinds === undefined ? null : [...kinds]], signal)).rows
    const wanted = kindFilter(kinds)
    const objects: ObjectInfo[] = []
    for (const row of rows) {
      const kind = objectKind(String(row[1] ?? ''))
      if (!wanted(kind)) continue
      const comment = text(row[4])
      const estimate = row[5] === null || row[5] === undefined ? undefined : Number(row[5])
      const details = parseDetails(row[3])
      objects.push({
        name: String(row[0] ?? ''), kind, schema: String(row[2] ?? ''),
        ...(comment === undefined || comment === '' ? {} : { comment }),
        ...(estimate !== undefined && Number.isFinite(estimate) && estimate >= 0 ? { rowsEstimate: estimate } : {}),
        ...(details === undefined ? {} : { details }),
      })
    }
    return objects
  }

  interface RelationHead { readonly oid: number; readonly relkind: string; readonly comment: string; readonly schema: string; readonly name: string }

  const lookup = async (ref: ObjectRef, signal: AbortSignal): Promise<RelationHead> => {
    const schema = schemaOf(ref.namespace)
    const result = await run.query(
      'SELECT c.oid, c.relkind, COALESCE(obj_description(c.oid, \'pg_class\'), \'\') AS comment, n.nspname, c.relname '
      + 'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
      + 'WHERE n.nspname = COALESCE($1::text, current_schema()) AND c.relname = $2::text '
      + 'AND c.relkind IN (\'r\', \'p\', \'v\', \'m\', \'f\') LIMIT 1',
      [schema, ref.name], signal,
    )
    const row = result.rows[0]
    if (row === undefined) throw notFound(`${schema !== undefined && schema !== '' ? `${schema}.` : ''}${ref.name}`)
    const actualKind = relationKind(String(row[1] ?? ''))
    // `ref.kind` is optional, but when supplied it must not let a same-named table shadow a trigger,
    // sequence or type (or a view).
    if (ref.kind !== undefined && ref.kind !== actualKind) {
      throw notFound(`${schema !== undefined && schema !== '' ? `${schema}.` : ''}${ref.name}`)
    }
    return {
      oid: Number(row[0]), relkind: String(row[1] ?? ''), comment: text(row[2]) ?? '',
      schema: String(row[3] ?? ''), name: String(row[4] ?? ref.name),
    }
  }

  const describe = async (ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription> => {
    const head = await lookup(ref, signal)
    const kind = relationKind(head.relkind)
    const columnRows = (await run.query(
      'SELECT a.attname, a.attnum, format_type(a.atttypid, a.atttypmod) AS native_type, '
      + 'a.attnotnull, a.attgenerated, a.attidentity, t.typname AS udt_name, t.typtype, bt.typname AS base_udt_name, bt.typtype AS base_typtype, '
      + 'CASE WHEN t.typtype = \'d\' THEN t.typtypmod ELSE a.atttypmod END AS typmod, '
      + 'col_description(a.attrelid, a.attnum) AS column_comment, '
      + 'CASE WHEN a.attgenerated = \'\' AND a.attidentity = \'\' THEN pg_get_expr(d.adbin, d.adrelid) END AS default_expr '
      + 'FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid LEFT JOIN pg_type bt ON bt.oid = t.typbasetype '
      + 'LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum '
      + 'WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum',
      [head.oid], signal,
    )).rows
    const columns: ColumnMetadata[] = columnRows.map((row, index) => {
      const name = String(row[0] ?? '')
      const nativeType = String(row[2] ?? '')
      const generated = String(row[4] ?? '') !== ''
      const identity = String(row[5] ?? '') !== ''
      const udtName = String(row[6] ?? '')
      const typtype = String(row[7] ?? '')
      const baseName = text(row[8]) ?? ''
      const baseTyptype = text(row[9]) ?? ''
      // Enums read as text; domains take their base type; composites / ranges stay unknown.
      const mappedName = typtype === 'd' ? baseName : udtName
      const logicalType: ColumnMetadata['logicalType'] = typtype === 'e' ? 'text'
        : typtype === 'd' ? (baseTyptype === 'e' ? 'text' : logicalTypeForUdtName(mappedName))
        : logicalTypeForUdtName(mappedName)
      const comment = text(row[11])
      // Identity and generated columns have no DEFAULT clause (their pg_attrdef row holds the generation expression).
      const defaultValue = generated || identity ? undefined : text(row[12])
      return {
        name, ordinal: Number(row[1] ?? index + 1), nativeType, logicalType,
        nullable: !bool(row[3]), generated, identity, editable: !generated && logicalType !== 'unknown',
        ...typmodBounds(mappedName, Number(row[10])),
        ...(defaultValue === undefined || defaultValue === '' ? {} : { defaultValue }),
        ...(comment === undefined || comment === '' ? {} : { comment }),
      }
    })

    const indexRows = (await run.query(
      'SELECT i.relname AS index_name, ix.indisprimary, ix.indisunique, am.amname AS method, '
      + '(ix.indpred IS NOT NULL) AS is_partial, ix.indisvalid, k.ord, k.attnum, a.attname, '
      + 'pg_get_indexdef(ix.indexrelid, k.ord::int, true) AS column_def, k.indoption '
      + 'FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_am am ON am.oid = i.relam '
      + 'CROSS JOIN LATERAL unnest(ix.indkey, ix.indoption) WITH ORDINALITY AS k(attnum, indoption, ord) '
      + 'LEFT JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum AND k.attnum > 0 '
      + 'WHERE ix.indrelid = $1 AND k.ord <= ix.indnkeyatts ORDER BY i.relname, k.ord',
      [head.oid], signal,
    )).rows
    interface IndexGroup {
      readonly name: string; readonly primary: boolean; readonly unique: boolean; readonly method: string
      readonly partial: boolean; readonly valid: boolean; readonly columns: IndexColumn[]
      expressional: boolean; allNotNull: boolean
    }
    const groups: IndexGroup[] = []
    const byName = new Map<string, IndexGroup>()
    const nullableByName = new Map(columns.map((column) => [column.name, column.nullable]))
    for (const row of indexRows) {
      const name = String(row[0] ?? '')
      let group = byName.get(name)
      if (group === undefined) {
        group = {
          name, primary: bool(row[1]), unique: bool(row[2]), method: String(row[3] ?? ''),
          partial: bool(row[4]), valid: bool(row[5]), columns: [], expressional: false, allNotNull: true,
        }
        byName.set(name, group)
        groups.push(group)
      }
      const attnum = Number(row[7] ?? 0)
      const columnDef = text(row[9])
      const columnName = text(row[8]) ?? columnDef ?? ''
      group.columns.push({ name: columnName, position: Number(row[6] ?? group.columns.length + 1), direction: indexDirection(row[10]) })
      if (attnum <= 0 || text(row[8]) === undefined) group.expressional = true
      if (columnName === '' || nullableByName.get(columnName) !== false) group.allNotNull = false
    }
    const indexes: IndexInfo[] = groups.map((group) => ({
      name: group.name, kind: group.primary ? 'primary' : group.unique ? 'unique' : 'nonUnique',
      columns: [...group.columns], ...(group.partial ? { partial: true } : {}), ...(group.method === '' ? {} : { method: group.method }),
    }))
    // Only valid, non-expressional indexes are locator material; the listing above keeps the others visible.
    const locators: IndexInfo[] = groups.filter((group) => group.valid && !group.expressional).map((group) => ({
      name: group.name, kind: group.primary ? 'primary' as const : group.unique ? 'unique' as const : 'nonUnique' as const, columns: [...group.columns],
      ...(group.partial ? { partial: true } : {}),
    }))
    const { rowIdentity, rowIdentityCandidates } = deriveRowIdentity(locators, columns)

    const fkRows = (await run.query(
      'SELECT con.conname, src.attname, tn.nspname, tgt.relname, tatt.attname, k.ord, con.confdeltype, con.confupdtype '
      + 'FROM pg_constraint con JOIN pg_class tgt ON tgt.oid = con.confrelid JOIN pg_namespace tn ON tn.oid = tgt.relnamespace '
      + 'CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(src_attnum, tgt_attnum, ord) '
      + 'JOIN pg_attribute src ON src.attrelid = con.conrelid AND src.attnum = k.src_attnum '
      + 'JOIN pg_attribute tatt ON tatt.attrelid = tgt.oid AND tatt.attnum = k.tgt_attnum '
      + 'WHERE con.contype = \'f\' AND con.conrelid = $1 ORDER BY con.conname, k.ord',
      [head.oid], signal,
    )).rows
    const foreignKeys: ForeignKeyInfo[] = []
    for (const [name, parts] of groupRows(fkRows, (row) => String(row[0] ?? ''))) {
      const onDelete = fkAction(parts[0]?.[6])
      const onUpdate = fkAction(parts[0]?.[7])
      foreignKeys.push({
        name,
        columns: parts.flatMap((row) => text(row[1]) ?? []),
        references: { namespace: [String(parts[0]?.[2] ?? '')], table: String(parts[0]?.[3] ?? ''), columns: parts.flatMap((row) => text(row[4]) ?? []) },
        ...(onDelete === undefined ? {} : { onDelete }), ...(onUpdate === undefined ? {} : { onUpdate }),
      })
    }

    const checkConstraints: CheckConstraintInfo[] = (await run.query(
      'SELECT con.conname, pg_get_constraintdef(con.oid, true) FROM pg_constraint con WHERE con.contype = \'c\' AND con.conrelid = $1 ORDER BY con.conname',
      [head.oid], signal,
    )).rows.map((row) => ({ name: String(row[0] ?? ''), expression: String(row[1] ?? '') }))

    const triggers: TriggerSummary[] = (await run.query(
      'SELECT t.tgname, t.tgtype FROM pg_trigger t WHERE t.tgrelid = $1 AND NOT t.tgisinternal ORDER BY t.tgname',
      [head.oid], signal,
    )).rows.map((row) => ({ name: String(row[0] ?? ''), timing: triggerTiming(row[1]), event: triggerEvent(row[1]) }))

    const partitionRow = head.relkind === 'p' ? (await run.query(
      'SELECT pt.partstrat, pg_get_partkeydef(pt.partrelid) FROM pg_partitioned_table pt WHERE pt.partrelid = $1',
      [head.oid], signal,
    )).rows[0] : undefined

    const namespace = [head.schema]
    const result: ObjectDescription = {
      ref: { namespace, name: head.name, kind }, kind, columns, indexes, foreignKeys, rowIdentity,
      ...(rowIdentityCandidates.length === 0 ? {} : { rowIdentityCandidates }),
      checkConstraints, triggers,
      ...(partitionRow === undefined ? {} : { partition: { strategy: partitionStrategy(partitionRow[0]), ...(partitionKey(partitionRow[1]) === undefined ? {} : { key: partitionKey(partitionRow[1])! }) } }),
      ...(head.comment === '' ? {} : { comment: head.comment }),
    }
    return result
  }

  /** A trigger, sequence or user type by name; `kind` narrows the search when the caller knows. */
  const lookupOther = async (ref: ObjectRef, signal: AbortSignal): Promise<{ readonly kind: ObjectKind; readonly oid: number; readonly schema: string; readonly name: string } | undefined> => {
    const schema = schemaOf(ref.namespace)
    const otherKinds: readonly ObjectKind[] = ['trigger', 'sequence', 'type']
    const kinds: readonly ObjectKind[] = ref.kind === undefined ? otherKinds : otherKinds.includes(ref.kind) ? [ref.kind] : []
    for (const kind of kinds) {
      const sql = kind === 'trigger'
        ? 'SELECT t.oid, n.nspname, t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = COALESCE($1::text, current_schema()) AND t.tgname = $2::text AND NOT t.tgisinternal LIMIT 1'
        : kind === 'sequence'
          ? "SELECT c.oid, n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = COALESCE($1::text, current_schema()) AND c.relname = $2::text AND c.relkind = 'S' LIMIT 1"
          : "SELECT t.oid, n.nspname, t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = COALESCE($1::text, current_schema()) AND t.typname = $2::text AND t.typtype IN ('e', 'd', 'c', 'r', 'm') AND NOT EXISTS (SELECT 1 FROM pg_class rc WHERE rc.oid = t.typrelid AND rc.relkind <> 'c') LIMIT 1"
      const row = (await run.query(sql, [schema, ref.name], signal)).rows[0]
      if (row !== undefined) return { kind, oid: Number(row[0]), schema: String(row[1] ?? ''), name: String(row[2] ?? ref.name) }
    }
    return undefined
  }

  const triggerDdl = async (oid: number, signal: AbortSignal): Promise<string> => {
    const row = (await run.query('SELECT pg_get_triggerdef($1::oid, true)', [oid], signal)).rows[0]
    const definition = text(row?.[0]) ?? ''
    return definition === '' ? '' : `${definition.replace(/;\s*$/, '')};\n`
  }

  const sequenceDdl = async (oid: number, qualified: string, signal: AbortSignal): Promise<string> => {
    const row = (await run.query(
      'SELECT format_type(s.seqtypid, NULL), s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle FROM pg_sequence s WHERE s.seqrelid = $1::oid',
      [oid], signal,
    )).rows[0]
    if (row === undefined) throw notFound(qualified)
    const number = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value))
    const parts = [`CREATE SEQUENCE ${qualified}`]
    if (typeof row[0] === 'string' && row[0] !== 'bigint') parts.push(`AS ${row[0]}`)
    if (number(row[2]) !== undefined) parts.push(`INCREMENT BY ${number(row[2])}`)
    if (number(row[1]) !== undefined) parts.push(`START WITH ${number(row[1])}`)
    if (number(row[3]) !== undefined) parts.push(`MINVALUE ${number(row[3])}`)
    if (number(row[4]) !== undefined) parts.push(`MAXVALUE ${number(row[4])}`)
    if (number(row[5]) !== undefined) parts.push(`CACHE ${number(row[5])}`)
    parts.push(bool(row[6]) ? 'CYCLE' : 'NO CYCLE')
    return `${parts.join(' ')};\n`
  }

  const typeDdl = async (oid: number, qualified: string, signal: AbortSignal): Promise<string> => {
    const head = (await run.query(
      "SELECT t.typtype, t.typnotnull, pg_get_expr(t.typdefaultbin, t.oid), t.typbasetype, format_type(t.typbasetype, t.typtypmod), t.typelem "
      + 'FROM pg_type t WHERE t.oid = $1::oid',
      [oid], signal,
    )).rows[0]
    if (head === undefined) throw notFound(qualified)
    const typtype = String(head[0] ?? '')
    if (typtype === 'e') {
      const labels = (await run.query('SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = $1::oid ORDER BY e.enumsortorder', [oid], signal)).rows.map((row) => `'${String(row[0] ?? '').replaceAll("'", "''")}'`)
      return `CREATE TYPE ${qualified} AS ENUM (${labels.join(', ')});\n`
    }
    if (typtype === 'c') {
      const attributes = (await run.query(
        'SELECT a.attname, format_type(a.atttypid, a.atttypmod) FROM pg_type t JOIN pg_attribute a ON a.attrelid = t.typrelid WHERE t.oid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum',
        [oid], signal,
      )).rows.map((row) => `${dialect.quoteIdentifier(String(row[0] ?? ''))} ${String(row[1] ?? '')}`)
      return `CREATE TYPE ${qualified} AS (${attributes.join(', ')});\n`
    }
    if (typtype === 'r') {
      const range = (await run.query(
        'SELECT format_type(r.rngsubtype, NULL), r.rngmultitypid, r.rngcanonical::oid, r.rngcanonical::text, r.rngsubdiff::oid, r.rngsubdiff::text FROM pg_range r WHERE r.rngtypid = $1::oid',
        [oid], signal,
      )).rows[0]
      if (range === undefined) throw notFound(qualified)
      const parts = [`subtype = ${String(range[0] ?? '')}`]
      if (Number(range[2]) > 0) parts.push(`canonical = ${text(range[3])}`)
      if (Number(range[4]) > 0) parts.push(`subtype_diff = ${text(range[5])}`)
      return `CREATE TYPE ${qualified} AS RANGE (${parts.join(', ')});\n`
    }
    if (typtype === 'm') {
      // A multirange type is created implicitly with its range; return the owning range's DDL.
      const owner = (await run.query(
        'SELECT r.rngtypid, n.nspname, t.typname FROM pg_range r JOIN pg_type t ON t.oid = r.rngtypid '
        + 'JOIN pg_namespace n ON n.oid = t.typnamespace WHERE r.rngmultitypid = $1::oid',
        [oid], signal,
      )).rows[0]
      if (owner === undefined) throw notFound(qualified)
      const rangeRef: ObjectRef = { namespace: [String(owner[1] ?? '')], name: String(owner[2] ?? ''), kind: 'type' }
      return await typeDdl(Number(owner[0]), dialect.qualify(rangeRef), signal)
    }
    if (typtype === 'd') {
      const checks = (await run.query(
        "SELECT con.conname, pg_get_constraintdef(con.oid, true) FROM pg_constraint con WHERE con.contype = 'c' AND con.contypid = $1::oid ORDER BY con.conname",
        [oid], signal,
      )).rows.map((row) => `CONSTRAINT ${dialect.quoteIdentifier(String(row[0] ?? ''))} ${String(row[1] ?? '')}`)
      const definition = [`CREATE DOMAIN ${qualified} AS ${String(head[4] ?? '')}`]
      if (typeof head[2] === 'string' && head[2] !== '') definition.push(`DEFAULT ${head[2]}`)
      if (bool(head[1])) definition.push('NOT NULL')
      for (const check of checks) definition.push(check)
      return `${definition.join(' ')};\n`
    }
    throw notFound(qualified)
  }

  const ddl = async (ref: ObjectRef, signal: AbortSignal): Promise<string> => {
    const relation = await lookup(ref, signal).catch((error: unknown) => {
      if ((error as DriverError).driverCode === 'DC_OBJECT_NOT_FOUND') return undefined
      throw error
    })
    if (relation === undefined) {
      const other = await lookupOther(ref, signal)
      if (other === undefined) throw notFound(`${schemaOf(ref.namespace) !== null && schemaOf(ref.namespace) !== undefined ? `${schemaOf(ref.namespace)}.` : ''}${ref.name}`)
      const qualified = dialect.qualify({ namespace: [other.schema], name: other.name, kind: other.kind })
      if (other.kind === 'trigger') return triggerDdl(other.oid, signal)
      if (other.kind === 'sequence') return sequenceDdl(other.oid, qualified, signal)
      if (other.kind === 'type') return typeDdl(other.oid, qualified, signal)
      throw notFound(qualified)
    }
    const head = relation
    const objectRef: ObjectRef = { namespace: [head.schema], name: head.name, kind: relationKind(head.relkind) }
    const qualified = dialect.qualify(objectRef)
    if (head.relkind === 'v' || head.relkind === 'm') {
      const view = await run.query('SELECT pg_get_viewdef($1::oid, true) AS definition', [head.oid], signal)
      const definition = String(view.rows[0]?.[0] ?? '').trim().replace(/;\s*$/, '')
      const keyword = head.relkind === 'm' ? 'CREATE MATERIALIZED VIEW' : 'CREATE OR REPLACE VIEW'
      return `${keyword} ${qualified} AS\n${definition};\n`
    }
    // A partition child is recreated with PARTITION OF … FOR VALUES … rather than a bare table.
    if (head.relkind === 'r') {
      const parent = (await run.query(
        'SELECT pn.nspname, pc.relname, pg_get_expr(c.relpartbound, c.oid) '
        + 'FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = pc.relnamespace '
        + 'JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhrelid = $1 LIMIT 1',
        [head.oid], signal,
      )).rows[0]
      if (parent !== undefined && typeof parent[2] === 'string' && parent[2] !== '') {
        const parentRef: ObjectRef = { namespace: [String(parent[0] ?? '')], name: String(parent[1] ?? ''), kind: 'table' }
        return `CREATE TABLE ${qualified} PARTITION OF ${dialect.qualify(parentRef)} ${parent[2]};\n`
      }
    }
    const description = await describe(ref, signal)
    const extras = (await run.query(
      'SELECT a.attname, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid) AS expression '
      + 'FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum '
      + 'WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum',
      [head.oid], signal,
    )).rows
    const extraByName = new Map(extras.map((row) => [String(row[0] ?? ''), {
      identity: String(row[1] ?? ''), generated: String(row[2] ?? ''), expression: text(row[3]),
    }]))
    const parts: string[] = []
    for (const column of description.columns) {
      const extra = extraByName.get(column.name)
      let part = `${dialect.quoteIdentifier(column.name)} ${column.nativeType}`
      if (column.identity || (extra !== undefined && extra.identity !== '')) {
        part += extra?.identity === 'd' ? ' GENERATED BY DEFAULT AS IDENTITY' : ' GENERATED ALWAYS AS IDENTITY'
      } else if (column.generated || (extra !== undefined && extra.generated !== '')) {
        part += ` GENERATED ALWAYS AS (${extra?.expression ?? 'NULL'}) ${extra?.generated === 'v' ? 'VIRTUAL' : 'STORED'}`
      } else if (extra?.expression !== undefined && extra.expression !== null && extra.expression !== '') {
        part += ` DEFAULT ${extra.expression}`
      }
      if (!column.nullable) part += ' NOT NULL'
      parts.push(part)
    }
    const primaryKey = description.indexes.find((index) => index.kind === 'primary')
    if (primaryKey !== undefined && primaryKey.columns.length > 0) {
      parts.push(`CONSTRAINT ${dialect.quoteIdentifier(primaryKey.name)} PRIMARY KEY (${columnsOf(primaryKey).map((column) => dialect.quoteIdentifier(column)).join(', ')})`)
    }
    if (head.relkind !== 'v' && head.relkind !== 'm') {
      const constraints = (await run.query(
        "SELECT con.conname, pg_get_constraintdef(con.oid, true) FROM pg_constraint con WHERE con.conrelid = $1 AND con.contype IN ('u', 'c', 'f', 'x') ORDER BY con.conname",
        [head.oid], signal,
      )).rows
      for (const row of constraints) {
        const name = text(row[0])
        const definition = text(row[1])
        if (name !== undefined && definition !== undefined && definition !== '') parts.push(`CONSTRAINT ${dialect.quoteIdentifier(name)} ${definition}`)
      }
    }
    const keyword = head.relkind === 'f' ? 'CREATE FOREIGN TABLE' : 'CREATE TABLE'
    let suffix = ''
    if (head.relkind === 'f') {
      const foreign = (await run.query(
        'SELECT fs.srvname, ft.ftoptions FROM pg_foreign_table ft JOIN pg_foreign_server fs ON fs.oid = ft.ftserver WHERE ft.ftrelid = $1',
        [head.oid], signal,
      )).rows[0]
      if (foreign === undefined) throw notFound(qualified)
      suffix += ` SERVER ${dialect.quoteIdentifier(String(foreign[0] ?? ''))}`
      const options = foreignOptions(foreign[1])
      if (options.length > 0) {
        suffix += ` OPTIONS (${options.map(([key, value]) => `${dialect.quoteIdentifier(key)} ${dialect.literal({ kind: 'text', value }) ?? 'NULL'}`).join(', ')})`
      }
    } else if (head.relkind === 'p') {
      const definition = text((await run.query('SELECT pg_get_partkeydef($1::oid)', [head.oid], signal)).rows[0]?.[0])
      if (definition !== undefined && definition !== '') suffix += ` PARTITION BY ${definition}`
    }
    let indexes = ''
    if (head.relkind !== 'f') {
      const indexRows = (await run.query(
        'SELECT pg_get_indexdef(ix.indexrelid) FROM pg_index ix WHERE ix.indrelid = $1 AND ix.indisvalid '
        + 'AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = ix.indexrelid) ORDER BY ix.indexrelid',
        [head.oid], signal,
      )).rows
      for (const row of indexRows) {
        const definition = text(row[0])
        if (definition !== undefined && definition !== '') indexes += `${definition};\n`
      }
    }
    return `${keyword} ${qualified} (\n  ${parts.join(',\n  ')}\n)${suffix};\n${indexes}`
  }

  const routines = async (namespace: readonly string[], options: CatalogRoutinesOptions, signal: AbortSignal): Promise<RoutineInfo[]> => {
    const rows = (await run.query(
      'SELECT n.nspname, p.proname, p.prokind, pg_get_function_identity_arguments(p.oid) AS signature '
      + 'FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace '
      + 'WHERE n.nspname = COALESCE($1::text, current_schema()) AND p.prokind IN (\'f\', \'p\') '
      + 'ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)',
      [schemaOf(namespace)], signal,
    )).rows
    const wanted = kindFilter(options.kinds)
    return rows.flatMap((row) => {
      const signature = text(row[3])
      const kind = String(row[2] ?? '') === 'p' ? 'procedure' as const : 'function' as const
      if (!wanted(kind)) return []
      return [{
        namespace: [String(row[0] ?? '')], name: String(row[1] ?? ''), kind,
        ...(signature === undefined || signature === '' ? {} : { signature }),
      }]
    })
  }

  /**
   * `pg_get_functiondef` of one routine. `ref.name` may carry the identity-argument signature
   * (`add(integer, text)`) to pick one overload; without it an unambiguous name is enough, and an
   * ambiguous one is `not-found` with the candidate signatures listed. The returned `ref.name`
   * is the `name(signature)` actually matched.
   */
  const routineSource = async (ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource> => {
    const parsed = parseRoutineName(ref.name)
    const kindParam = ref.kind === 'procedure' ? 'p' : ref.kind === 'function' ? 'f' : null
    const rows = (await run.query(
      'SELECT pg_get_functiondef(p.oid) AS source, p.prokind, n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS signature '
      + 'FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace '
      + 'WHERE n.nspname = COALESCE($1::text, current_schema()) AND p.proname = $2::text '
      + 'AND p.prokind IN (\'f\', \'p\') AND ($3::text IS NULL OR p.prokind = $3::text) '
      + 'ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)',
      [schemaOf(ref.namespace), parsed.name, kindParam], signal,
    )).rows
    const candidates = rows.map((row) => ({ row, signature: text(row[4]) ?? '' }))
    const matches = parsed.signature === undefined
      ? candidates
      : candidates.filter((candidate) => normalizeSignature(candidate.signature) === normalizeSignature(parsed.signature!))
    const label = `${schemaOf(ref.namespace) !== null && schemaOf(ref.namespace) !== undefined ? `${schemaOf(ref.namespace)}.` : ''}${ref.name}`
    if (matches.length !== 1) {
      throw notFound(label, candidates.map((candidate) => `${String(candidate.row[3] ?? parsed.name)}(${candidate.signature})`))
    }
    const match = matches[0]!
    const kind = String(match.row[1] ?? '') === 'p' ? 'procedure' as const : 'function' as const
    return {
      ref: { namespace: [String(match.row[2] ?? '')], name: `${String(match.row[3] ?? parsed.name)}(${match.signature})`, kind },
      source: String(match.row[0] ?? ''),
    }
  }

  const search = async (needle: string, namespace: readonly string[] | undefined, limit: number, options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> => {
    const requested = Math.trunc(limit)
    if (!Number.isFinite(requested) || requested <= 0) return []
    const capped = Math.min(requested, 1000)
    const pattern = `%${needle.replace(/[\\%_]/g, '\\$&')}%`
    return listObjects(schemaOf(namespace), pattern, capped, options.kinds, signal)
  }

  return {
    namespaces: async (signal: AbortSignal): Promise<NamespaceInfo[]> => {
      const rows = (await run.query(
        'SELECT n.nspname, (n.nspname = current_schema()) AS is_default '
        + `FROM pg_namespace n WHERE ${SYSTEM_SCHEMAS} `
        + 'ORDER BY (n.nspname = current_schema()) DESC, n.nspname',
        [], signal,
      )).rows
      return rows.map((row) => ({ path: [String(row[0] ?? '')], isDefault: bool(row[1]) }))
    },
    objects: async (namespace: readonly string[], options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> =>
      listObjects(schemaOf(namespace), null, null, options.kinds, signal),
    describe,
    ddl,
    routines,
    routineSource,
    search,
  }
}

/** `pg_foreign_table.ftoptions` arrives as `{key=value,...}` text or an array of `key=value` strings. */
function foreignOptions(value: unknown): [string, string][] {
  let items: readonly unknown[]
  if (Array.isArray(value)) items = value
  else if (typeof value === 'string') {
    const parsed = parsePgArrayLiteral(value)
    if (parsed === undefined) return []
    items = parsed
  } else return []
  const options: [string, string][] = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    const at = item.indexOf('=')
    if (at <= 0) continue
    options.push([item.slice(0, at), item.slice(at + 1)])
  }
  return options
}

/** The `details` JSON text of the object listing as a JSON object; unreadable text yields none. */
function parseDetails(value: unknown): JsonObject | undefined {
  if (typeof value !== 'string' || value === '' || value === 'null') return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as JsonObject) : undefined
  } catch { return undefined }
}
