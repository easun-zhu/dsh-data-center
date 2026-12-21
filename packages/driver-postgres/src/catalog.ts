/** PostgreSQL catalog facets: read-only metadata via parameterised pg_catalog queries. */
import type { CatalogFacet, DialectRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type {
  ColumnMetadata, DriverError, ForeignKeyInfo, IndexInfo, NamespaceInfo, ObjectDescription, ObjectInfo, ObjectKind, ObjectRef,
  RoutineInfo, RoutineSource, RowIdentity, UniqueKeyCandidate,
} from '@dsh-data-center/driver-sdk/wire'
import type { QueryRunner } from './client.ts'
import { logicalTypeForUdtName } from './codec.ts'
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
    case 'procedure': return 'procedure'
    case 'function': return 'function'
    case 'table': return 'table'
    default: return 'other'
  }
}
function relationKind(relkind: string): ObjectKind {
  if (relkind === 'v') return 'view'
  if (relkind === 'm') return 'materialized-view'
  return 'table'
}
function notFound(ref: ObjectRef, schema: string | undefined): DriverError {
  const label = `${schema !== undefined && schema !== '' ? `${schema}.` : ''}${ref.name}`
  return makeDriverError('unknown', `The relation "${label}" was not found, or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
}

interface RelationHead { readonly oid: number; readonly relkind: string; readonly comment: string; readonly schema: string; readonly name: string }

export function createCatalogFacet(run: QueryRunner, dialect: DialectRuntime, options: CatalogOptions = {}): CatalogFacet {
  const schemaOf = (namespace: readonly string[] | undefined): string | null => namespace?.[0] ?? options.defaultNamespace?.[0] ?? null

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
    if (row === undefined) throw notFound(ref, schema ?? undefined)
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
      + 'a.attnotnull, a.attgenerated, a.attidentity, t.typname AS udt_name, t.typtype, bt.typname AS base_udt_name '
      + 'FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid '
      + 'LEFT JOIN pg_type bt ON bt.oid = t.typbasetype '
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
      const baseName = text(row[8])
      const mappedName = typtype === 'd' && baseName !== undefined && baseName !== '' ? baseName : udtName
      const logicalType = logicalTypeForUdtName(mappedName)
      return {
        name, ordinal: Number(row[1] ?? index + 1), nativeType, logicalType,
        nullable: !bool(row[3]), generated, identity, editable: !generated && logicalType !== 'unknown',
      }
    })

    const indexRows = (await run.query(
      'SELECT i.relname AS index_name, ix.indisprimary, ix.indisunique, am.amname AS method, '
      + '(ix.indpred IS NOT NULL) AS is_partial, ix.indisvalid, k.ord, k.attnum, a.attname, '
      + 'pg_get_indexdef(ix.indexrelid, k.ord::int, true) AS column_def '
      + 'FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_am am ON am.oid = i.relam '
      + 'CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) '
      + 'LEFT JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum AND k.attnum > 0 '
      + 'WHERE ix.indrelid = $1 AND k.ord <= ix.indnkeyatts ORDER BY i.relname, k.ord',
      [head.oid], signal,
    )).rows
    interface IndexGroup {
      readonly name: string; readonly primary: boolean; readonly unique: boolean; readonly method: string
      readonly partial: boolean; readonly valid: boolean; readonly columns: string[]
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
      const columnName = text(row[8]) ?? text(row[9]) ?? ''
      group.columns.push(columnName)
      if (attnum <= 0 || text(row[8]) === undefined) group.expressional = true
      if (columnName === '' || nullableByName.get(columnName) !== false) group.allNotNull = false
    }
    const indexes: IndexInfo[] = groups.map((group) => ({
      name: group.name, kind: group.primary ? 'primary' : group.unique ? 'unique' : 'nonUnique',
      columns: [...group.columns], ...(group.partial ? { partial: true } : {}), ...(group.method === '' ? {} : { method: group.method }),
    }))
    let rowIdentity: RowIdentity = { columns: [], kind: 'none' }
    const rowIdentityCandidates: UniqueKeyCandidate[] = groups
      .filter((group) => group.unique && !group.primary && group.valid && !group.partial && !group.expressional && group.allNotNull && group.columns.length > 0)
      .map((group) => ({ index: group.name, columns: [...group.columns] }))
    const primary = groups.find((group) => group.primary && group.valid && group.columns.length > 0)
    if (primary !== undefined) {
      rowIdentity = { columns: [...primary.columns], kind: 'primary-key' }
    } else if (rowIdentityCandidates[0] !== undefined) rowIdentity = { columns: [...rowIdentityCandidates[0].columns], kind: 'unique-key' }

    const fkRows = (await run.query(
      'SELECT con.conname, src.attname, tn.nspname, tgt.relname, tatt.attname, k.ord '
      + 'FROM pg_constraint con JOIN pg_class tgt ON tgt.oid = con.confrelid JOIN pg_namespace tn ON tn.oid = tgt.relnamespace '
      + 'CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(src_attnum, tgt_attnum, ord) '
      + 'JOIN pg_attribute src ON src.attrelid = con.conrelid AND src.attnum = k.src_attnum '
      + 'JOIN pg_attribute tatt ON tatt.attrelid = tgt.oid AND tatt.attnum = k.tgt_attnum '
      + 'WHERE con.contype = \'f\' AND con.conrelid = $1 ORDER BY con.conname, k.ord',
      [head.oid], signal,
    )).rows
    const foreignKeys: ForeignKeyInfo[] = []
    const fkByName = new Map<string, { name: string; columns: string[]; namespace: string[]; table: string; refColumns: string[] }>()
    for (const row of fkRows) {
      const name = String(row[0] ?? '')
      let entry = fkByName.get(name)
      if (entry === undefined) {
        entry = { name, columns: [], namespace: [String(row[2] ?? '')], table: String(row[3] ?? ''), refColumns: [] }
        fkByName.set(name, entry)
        foreignKeys.push({
          name, columns: [], references: { namespace: [], table: '', columns: [] },
        } as ForeignKeyInfo)
      }
      const column = text(row[1]); const referenced = text(row[4])
      if (column !== undefined) entry.columns.push(column)
      if (referenced !== undefined) entry.refColumns.push(referenced)
    }
    for (const entry of fkByName.values()) {
      const index = foreignKeys.findIndex((candidate) => candidate.name === entry.name)
      if (index >= 0) {
        foreignKeys[index] = {
          name: entry.name, columns: entry.columns,
          references: { namespace: entry.namespace, table: entry.table, columns: entry.refColumns },
        }
      }
    }

    const namespace = [head.schema]
    const result: ObjectDescription = {
      ref: { namespace, name: head.name, kind }, kind, columns, indexes, foreignKeys, rowIdentity,
      ...(rowIdentityCandidates.length === 0 ? {} : { rowIdentityCandidates }),
      ...(head.comment === '' ? {} : { comment: head.comment }),
    }
    return result
  }

  const ddl = async (ref: ObjectRef, signal: AbortSignal): Promise<string> => {
    const head = await lookup(ref, signal)
    const objectRef: ObjectRef = { namespace: [head.schema], name: head.name, kind: relationKind(head.relkind) }
    const qualified = dialect.qualify(objectRef)
    if (head.relkind === 'v' || head.relkind === 'm') {
      const view = await run.query('SELECT pg_get_viewdef($1::oid, true) AS definition', [head.oid], signal)
      const definition = String(view.rows[0]?.[0] ?? '').trim().replace(/;\s*$/, '')
      const keyword = head.relkind === 'm' ? 'CREATE MATERIALIZED VIEW' : 'CREATE OR REPLACE VIEW'
      return `${keyword} ${qualified} AS\n${definition};\n`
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
      parts.push(`PRIMARY KEY (${primaryKey.columns.map((column) => dialect.quoteIdentifier(column)).join(', ')})`)
    }
    return `CREATE TABLE ${qualified} (\n  ${parts.join(',\n  ')}\n);\n`
  }

  const routines = async (namespace: readonly string[], signal: AbortSignal): Promise<RoutineInfo[]> => {
    const rows = (await run.query(
      'SELECT n.nspname, p.proname, p.prokind, pg_get_function_identity_arguments(p.oid) AS signature '
      + 'FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace '
      + 'WHERE n.nspname = COALESCE($1::text, current_schema()) AND p.prokind IN (\'f\', \'p\') '
      + 'ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)',
      [schemaOf(namespace)], signal,
    )).rows
    return rows.map((row) => {
      const signature = text(row[3])
      return {
        namespace: [String(row[0] ?? '')], name: String(row[1] ?? ''),
        kind: String(row[2] ?? '') === 'p' ? 'procedure' as const : 'function' as const,
        ...(signature === undefined || signature === '' ? {} : { signature }),
      }
    })
  }

  const routineSource = async (ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource> => {
    const kindParam = ref.kind === 'procedure' ? 'p' : ref.kind === 'function' ? 'f' : null
    const rows = (await run.query(
      'SELECT pg_get_functiondef(p.oid) AS source, p.prokind, n.nspname, p.proname '
      + 'FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace '
      + 'WHERE n.nspname = COALESCE($1::text, current_schema()) AND p.proname = $2::text '
      + 'AND p.prokind IN (\'f\', \'p\') AND ($3::text IS NULL OR p.prokind = $3::text) '
      + 'ORDER BY (p.prokind = \'f\') DESC, p.oid LIMIT 1',
      [schemaOf(ref.namespace), ref.name, kindParam], signal,
    )).rows
    const row = rows[0]
    if (row === undefined) {
      throw makeDriverError('unknown', `The routine "${ref.name}" was not found, or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
    }
    const kind = String(row[1] ?? '') === 'p' ? 'procedure' as const : 'function' as const
    return {
      ref: { namespace: [String(row[2] ?? '')], name: String(row[3] ?? ref.name), kind },
      source: String(row[0] ?? ''),
    }
  }

  const search = async (literal: string, namespace: readonly string[] | undefined, limit: number, signal: AbortSignal): Promise<ObjectInfo[]> => {
    const requested = Math.trunc(limit)
    if (!Number.isFinite(requested) || requested <= 0) return []
    const capped = Math.min(requested, 1000)
    const pattern = `%${literal.replace(/[\\%_]/g, '\\$&')}%`
    const rows = (await run.query(
      'SELECT DISTINCT hits.name, hits.kind, hits.schema FROM ('
      + 'SELECT c.relname::text AS name, '
      + 'CASE c.relkind WHEN \'v\' THEN \'view\' WHEN \'m\' THEN \'materialized-view\' ELSE \'table\' END::text AS kind, '
      + 'n.nspname::text AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
      + 'WHERE c.relkind IN (\'r\', \'p\', \'v\', \'m\', \'f\') '
      + 'AND n.nspname NOT IN (\'pg_catalog\', \'information_schema\') AND n.nspname NOT LIKE \'pg_toast%\' '
      + 'AND n.nspname NOT LIKE \'pg_temp%\' AND n.nspname NOT LIKE \'pg_toast_temp%\' '
      + 'AND ($2::text IS NULL OR n.nspname = $2::text) AND c.relname ILIKE $1::text '
      + 'UNION ALL '
      + 'SELECT p.proname::text AS name, CASE p.prokind WHEN \'p\' THEN \'procedure\' ELSE \'function\' END::text AS kind, '
      + 'n.nspname::text AS schema FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace '
      + 'WHERE p.prokind IN (\'f\', \'p\') '
      + 'AND n.nspname NOT IN (\'pg_catalog\', \'information_schema\') AND n.nspname NOT LIKE \'pg_toast%\' '
      + 'AND n.nspname NOT LIKE \'pg_temp%\' AND n.nspname NOT LIKE \'pg_toast_temp%\' '
      + 'AND ($2::text IS NULL OR n.nspname = $2::text) AND p.proname ILIKE $1::text'
      + ') AS hits ORDER BY hits.name, hits.kind, hits.schema LIMIT $3::int',
      [pattern, schemaOf(namespace), capped], signal,
    )).rows
    return rows.map((row) => ({ name: String(row[0] ?? ''), kind: objectKind(String(row[1] ?? '')), schema: String(row[2] ?? '') }))
  }

  return {
    namespaces: async (signal: AbortSignal): Promise<NamespaceInfo[]> => {
      const rows = (await run.query(
        'SELECT n.nspname, (n.nspname = current_schema()) AS is_default '
        + 'FROM pg_namespace n WHERE n.nspname NOT IN (\'pg_catalog\', \'information_schema\') '
        + 'AND n.nspname NOT LIKE \'pg_toast%\' AND n.nspname NOT LIKE \'pg_temp%\' AND n.nspname NOT LIKE \'pg_toast_temp%\' '
        + 'ORDER BY (n.nspname = current_schema()) DESC, n.nspname',
        [], signal,
      )).rows
      return rows.map((row) => ({ name: String(row[0] ?? ''), isDefault: bool(row[1]) }))
    },
    objects: async (namespace: readonly string[], signal: AbortSignal): Promise<ObjectInfo[]> => {
      const rows = (await run.query(
        'SELECT hits.name, hits.kind, hits.schema FROM ('
        + 'SELECT t.table_name::text AS name, CASE WHEN t.table_type = \'VIEW\' THEN \'view\' ELSE \'table\' END::text AS kind, '
        + 't.table_schema::text AS schema FROM information_schema.tables t '
        + 'WHERE t.table_schema = COALESCE($1::text, current_schema()) '
        + 'UNION ALL '
        + 'SELECT m.matviewname::text AS name, \'materialized-view\'::text AS kind, m.schemaname::text AS schema '
        + 'FROM pg_matviews m WHERE m.schemaname = COALESCE($1::text, current_schema())'
        + ') AS hits ORDER BY hits.kind, hits.name',
        [schemaOf(namespace)], signal,
      )).rows
      return rows.map((row) => ({ name: String(row[0] ?? ''), kind: objectKind(String(row[1] ?? '')), schema: String(row[2] ?? '') }))
    },
    describe,
    ddl,
    routines,
    routineSource,
    search,
  }
}
