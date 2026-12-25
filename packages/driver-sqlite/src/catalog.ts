/**
 * SQLite catalog facet: `pragma_table_list` / `sqlite_master` for the object list, table-valued
 * PRAGMA functions for columns, indexes and foreign keys, the DDL text for CHECK constraints and
 * trigger headers (`ddl.ts`). Every name crosses as a bound parameter; only schema names are
 * quoted identifiers (a PRAGMA takes no parameters).
 */
import type { CatalogFacet, CatalogObjectsOptions } from '@dsh-data-center/driver-sdk/runtime'
import type {
  CheckConstraintInfo, ColumnMetadata, ForeignKeyInfo, IndexColumn, IndexInfo, NamespaceInfo, ObjectDescription,
  ObjectInfo, ObjectKind, ObjectRef, TriggerSummary,
} from '@dsh-data-center/driver-sdk/wire'
import { deriveRowIdentity, groupRows } from '@dsh-data-center/driver-sdk/runtime'
import type { EncodedParam, RunnerColumn } from './protocol.ts'
import { declaredTypeBounds, logicalTypeForNativeType } from './values.ts'
import { objectNotFoundError } from './errors.ts'
import { quoteIdentifier } from './dialect.ts'
import { indexKeyTerms, primaryKeyIsDescending, tableCheckConstraints, triggerHeader } from './ddl.ts'

export interface CatalogQuery {
  readonly columns: readonly RunnerColumn[]
  readonly rows: readonly (readonly unknown[])[]
}

export interface CatalogDeps {
  readonly defaultSchema: () => string
  readonly query: (sql: string, params: readonly EncodedParam[], signal: AbortSignal) => Promise<CatalogQuery>
}

export type SqliteCatalogFacet = CatalogFacet & Required<Pick<CatalogFacet, 'ddl' | 'search'>>

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

function integer(value: unknown, fallback = 0): number {
  if (typeof value === 'bigint') return Number(value)
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function recordsOf(result: CatalogQuery): Record<string, unknown>[] {
  const names = result.columns.map((column) => column.name)
  return result.rows.map((row) => {
    const record: Record<string, unknown> = {}
    for (let index = 0; index < names.length; index += 1) record[names[index] ?? String(index)] = row[index]
    return record
  })
}

function normalizeNamespace(namespace: readonly string[] | undefined, fallback: string): string {
  const chosen = namespace?.find((part) => typeof part === 'string' && part.length > 0)
  return chosen ?? (fallback.length > 0 ? fallback : 'main')
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&')
}

function isWithoutRowid(sql: string): boolean {
  return /\bWITHOUT\s+ROWID\b/i.test(sql)
}

/** Applies the caller's `kinds` filter; an absent filter admits every kind. */
function filterKinds(objects: readonly ObjectInfo[], options: CatalogObjectsOptions): ObjectInfo[] {
  const kinds = options.kinds
  return kinds === undefined ? [...objects] : objects.filter((object) => kinds.includes(object.kind))
}

export function createCatalogFacet(deps: CatalogDeps): SqliteCatalogFacet {
  const defaultName = (): string => {
    const value = deps.defaultSchema()
    return value.length > 0 ? value : 'main'
  }
  const master = (schema: string): string => `${quoteIdentifier(schema)}.sqlite_master`

  /**
   * Every listable object of one schema in one statement: tables and views come from
   * `pragma_table_list`, whose `type` already tells shadow tables (FTS `*_content` / `*_data` /
   * `*_idx` / `*_docsize` / `*_config`, rtree `*_node` / `*_parent` / `*_rowid`) apart, so only
   * real tables, views and the virtual tables themselves are listed; triggers are rows of
   * `sqlite_master`; `sqlite_sequence` (present once a table uses AUTOINCREMENT) is the sequence.
   */
  const listSql = (schema: string): string => [
    `SELECT name, type, NULL AS tbl_name FROM pragma_table_list WHERE schema = ? AND type IN ('table', 'view', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`,
    `UNION ALL SELECT name, 'trigger', tbl_name FROM ${master(schema)} WHERE type = 'trigger'`,
    `UNION ALL SELECT name, 'sequence', NULL FROM ${master(schema)} WHERE type = 'table' AND name = 'sqlite_sequence'`,
  ].join(' ')

  const kindOf = (type: string): ObjectKind => (type === 'view' ? 'view' : type === 'trigger' ? 'trigger' : type === 'sequence' ? 'sequence' : 'table')

  const toObjects = (schema: string, result: CatalogQuery): ObjectInfo[] => recordsOf(result).map((record) => ({
    name: text(record.name),
    kind: kindOf(text(record.type)),
    schema,
    ...(record.type === 'trigger' ? { details: { table: text(record.tbl_name) } } : {}),
  }))

  return {
    async namespaces(signal: AbortSignal): Promise<NamespaceInfo[]> {
      const result = await deps.query('SELECT seq, name FROM pragma_database_list ORDER BY seq', [], signal)
      const fallback = defaultName()
      const names = recordsOf(result).map((record) => text(record.name)).filter((name) => name.length > 0)
      if (names.length === 0) names.push('main')
      // One attached database is one namespace level; `isDefault` marks the one unqualified names resolve in.
      return names.map((name) => ({ path: [name], ...(name === fallback ? { isDefault: true } : {}) }))
    },

    async objects(namespace: readonly string[], options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> {
      const schema = normalizeNamespace(namespace, defaultName())
      const result = await deps.query(`SELECT name, type, tbl_name FROM (${listSql(schema)}) ORDER BY name`, [schema], signal)
      return filterKinds(toObjects(schema, result), options)
    },

    async describe(ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription> {
      const schema = normalizeNamespace(ref.namespace, defaultName())
      const headRows = recordsOf(await deps.query(
        `SELECT type, sql FROM ${master(schema)} WHERE name = ? AND type IN ('table', 'view')`, [ref.name], signal,
      ))
      const head = headRows[0]
      if (head === undefined) throw objectNotFoundError(ref.name)
      const kind = head.type === 'view' ? 'view' as const : 'table' as const
      const sqlText = head.sql == null ? '' : String(head.sql)
      const withoutRowid = kind === 'table' && isWithoutRowid(sqlText)

      const columnRows = recordsOf(await deps.query(
        'SELECT cid, name, type, "notnull" AS not_null, dflt_value, pk, hidden FROM pragma_table_xinfo(?, ?) ORDER BY cid',
        [ref.name, schema], signal,
      ))
      const pkEntries = columnRows
        .map((row) => ({ row, pk: integer(row.pk) }))
        .filter((entry) => entry.pk > 0)
        .sort((left, right) => left.pk - right.pk)
      const pkColumns = pkEntries.map((entry) => text(entry.row.name))
      const singlePkRow = pkEntries.length === 1 ? pkEntries[0]!.row : undefined
      // A column is an alias of the rowid only when it is the one PRIMARY KEY, declared exactly
      // `INTEGER` (SQLite's type name, any case) and not `DESC`: `INTEGER PRIMARY KEY DESC` is a real
      // key with its own auto-index, so it never aliases the rowid.
      const rowidAlias = kind === 'table' && !withoutRowid && singlePkRow !== undefined
        && singlePkRow.type != null && String(singlePkRow.type).trim().toUpperCase() === 'INTEGER'
        && !primaryKeyIsDescending(sqlText, text(singlePkRow.name))

      const columns: ColumnMetadata[] = columnRows.map((row, index) => {
        const name = text(row.name)
        const nativeType = text(row.type)
        const pk = integer(row.pk)
        const hidden = integer(row.hidden)
        const generated = hidden === 2 || hidden === 3
        const identity = rowidAlias && pk > 0
        const defaultValue = row.dflt_value == null ? undefined : String(row.dflt_value)
        // Only `notnull` makes a column NOT NULL: SQLite lets a rowid table's PRIMARY KEY column hold
        // NULL unless it is declared NOT NULL (the rowid alias, which can never be NULL, is the exception).
        return {
          name,
          ordinal: integer(row.cid, index) + 1,
          nativeType,
          logicalType: logicalTypeForNativeType(nativeType),
          nullable: integer(row.not_null) === 0 && !identity,
          editable: kind === 'table' && !generated && hidden !== 1,
          generated,
          identity,
          ...declaredTypeBounds(nativeType),
          ...(defaultValue === undefined ? {} : { defaultValue }),
        }
      })

      const indexes: IndexInfo[] = []
      // One correlated join instead of one IPC round trip per index: the child process is a separate
      // process, so every statement costs a full round trip.
      const infoRows = recordsOf(await deps.query(
        'SELECT il.seq AS index_seq, il.name AS index_name, il."unique" AS is_unique, il.origin AS origin, il.partial AS partial, '
        + 'ii.seqno AS seqno, ii.name AS column_name, ii."desc" AS is_desc, ii.key AS is_key, '
        + `(SELECT sql FROM ${master(schema)} WHERE type = 'index' AND name = il.name) AS index_sql `
        + 'FROM pragma_index_list(?, ?) AS il JOIN pragma_index_xinfo(il.name, ?) AS ii ORDER BY il.seq, ii.seqno',
        [ref.name, schema, schema], signal,
      ))
      for (const [indexName, parts] of groupRows(infoRows, (row) => text(row.index_name))) {
        const entry = parts[0]!
        const origin = text(entry.origin)
        const unique = integer(entry.is_unique) === 1
        const indexKind: IndexInfo['kind'] = origin === 'pk' ? 'primary' : unique ? 'unique' : 'nonUnique'
        // xinfo includes auxiliary rowid columns (key=0); only key=1 entries are index columns.
        // Expression keys report name=NULL, so recover their text from CREATE INDEX to keep every
        // position present; DESC comes from xinfo rather than guessing from the name.
        const terms = indexKeyTerms(text(entry.index_sql))
        const indexColumns: IndexColumn[] = parts.filter((row) => integer(row.is_key) === 1).map((row) => {
          const seqno = integer(row.seqno)
          const name = text(row.column_name) || terms[seqno] || `(expression ${seqno + 1})`
          return {
            name, position: seqno + 1,
            ...(integer(row.is_desc) === 1 ? { direction: 'desc' as const } : {}),
          }
        })
        indexes.push({
          name: indexName, kind: indexKind, columns: indexColumns, method: 'BTREE',
          ...(integer(entry.partial) === 1 ? { partial: true } : {}),
        })
      }
      // A rowid-table primary key (INTEGER PRIMARY KEY) is not an index; surface it like every other driver.
      if (!indexes.some((index) => index.kind === 'primary') && pkColumns.length > 0) {
        indexes.unshift({
          name: 'PRIMARY', kind: 'primary', columns: pkColumns.map((name, index) => ({ name, position: index + 1 })), method: 'BTREE',
        })
      }

      const foreignKeys: ForeignKeyInfo[] = []
      const fkGroups = groupRows(recordsOf(await deps.query(
        'SELECT id, seq, "table" AS ref_table, "from" AS from_col, "to" AS to_col, on_update, on_delete FROM pragma_foreign_key_list(?, ?) ORDER BY id, seq',
        [ref.name, schema], signal,
      )), (row) => text(row.id))
      for (const [id, rows] of [...fkGroups.entries()].sort((left, right) => Number(left[0]) - Number(right[0]))) {
        const refTable = text(rows[0]?.ref_table)
        const fromColumns = rows.map((row) => text(row.from_col)).filter((name) => name.length > 0)
        let referencedColumns = rows.map((row) => (row.to_col == null ? undefined : text(row.to_col)))
        if (referencedColumns.some((name) => name === undefined || name === '')) {
          const parentRows = recordsOf(await deps.query(
            'SELECT name, pk FROM pragma_table_xinfo(?, ?) WHERE pk > 0 ORDER BY pk', [refTable, schema], signal,
          ))
          const parentPk = parentRows.map((row) => text(row.name))
          referencedColumns = referencedColumns.map((name, index) => (name !== undefined && name !== '' ? name : parentPk[index] ?? ''))
        }
        const action = (value: unknown): string | undefined => {
          const spelled = text(value).toUpperCase()
          return spelled === '' || spelled === 'NO ACTION' ? undefined : spelled
        }
        const onDelete = action(rows[0]?.on_delete)
        const onUpdate = action(rows[0]?.on_update)
        foreignKeys.push({
          name: `fk_${id}`, columns: fromColumns,
          references: { namespace: [schema], table: refTable, columns: referencedColumns as string[] },
          ...(onDelete === undefined ? {} : { onDelete }),
          ...(onUpdate === undefined ? {} : { onUpdate }),
        })
      }

      // Triggers live in sqlite_master with their table in `tbl_name`; `PRAGMA trigger_list` returns
      // nothing on this SQLite, so the timing / event come from the trigger's own header.
      const triggers: TriggerSummary[] = recordsOf(await deps.query(
        `SELECT name, sql FROM ${master(schema)} WHERE type = 'trigger' AND tbl_name = ? ORDER BY name`, [ref.name], signal,
      )).flatMap((row) => {
        const header = row.sql == null ? undefined : triggerHeader(String(row.sql))
        return header === undefined ? [] : [{ name: text(row.name), timing: header.timing, event: header.event }]
      })

      const checkConstraints: CheckConstraintInfo[] = kind === 'table' ? tableCheckConstraints(sqlText) : []

      // SQLite locates rows by INTEGER PRIMARY KEY or by the implicit rowid; it never trusts a unique index.
      const { rowIdentity } = deriveRowIdentity(indexes, columns, {
        uniqueKeyFallback: false,
        rowidAliases: kind === 'view' || withoutRowid ? [] : ['rowid', '_rowid_', 'oid'],
      })
      // rowid is a real hidden column. Expose its metadata when it is the row identity so Host
      // edit validation and the workbench can type and bind the key like any other column.
      if (rowIdentity.kind === 'rowid') {
        columns.push({
          name: rowIdentity.columns[0] as string, ordinal: columns.length + 1, nativeType: 'INTEGER', logicalType: 'integer',
          nullable: false, editable: false, generated: false, identity: true,
        })
      }

      return {
        ref: { namespace: [schema], name: ref.name, kind }, kind, columns, indexes, foreignKeys, rowIdentity,
        checkConstraints, triggers,
      }
    },

    /** The stored DDL text of any named object: a table, view, trigger or index. */
    async ddl(ref: ObjectRef, signal: AbortSignal): Promise<string> {
      const schema = normalizeNamespace(ref.namespace, defaultName())
      const rows = recordsOf(await deps.query(`SELECT sql FROM ${master(schema)} WHERE name = ?`, [ref.name], signal))
      const sql = rows[0]?.sql
      if (rows.length === 0 || sql === null || sql === undefined) throw objectNotFoundError(ref.name)
      return String(sql)
    },

    async search(
      searchText: string, namespace: readonly string[] | undefined, limit: number, options: CatalogObjectsOptions, signal: AbortSignal,
    ): Promise<ObjectInfo[]> {
      const schema = normalizeNamespace(namespace, defaultName())
      const capped = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 10000) : 0
      if (capped === 0) return []
      const pattern = `%${escapeLike(searchText)}%`
      // Filter kinds in SQL before LIMIT: filtering afterwards can return fewer than `limit` (or
      // nothing) even though later matching objects of a requested kind exist.
      let allowedTypes: string[] | undefined
      if (options.kinds !== undefined) {
        const types = new Set<string>()
        for (const kind of options.kinds) {
          if (kind === 'table') { types.add('table'); types.add('virtual') }
          else if (kind === 'view' || kind === 'trigger' || kind === 'sequence') types.add(kind)
        }
        allowedTypes = [...types]
        if (allowedTypes.length === 0) return []
      }
      const kindClause = allowedTypes === undefined ? '' : ` AND type IN (${allowedTypes.map(() => '?').join(', ')})`
      const params: Parameters<typeof deps.query>[1] = [schema, pattern, ...(allowedTypes ?? []), capped]
      const result = await deps.query(
        `SELECT name, type, tbl_name FROM (${listSql(schema)}) WHERE name LIKE ? ESCAPE '\\'${kindClause} ORDER BY name LIMIT ?`,
        params, signal,
      )
      return filterKinds(toObjects(schema, result), options)
    },
  }
}
