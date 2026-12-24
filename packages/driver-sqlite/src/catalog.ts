/** SQLite catalog facet: sqlite_master + table-valued PRAGMA functions with bound parameters. */
import type { CatalogFacet, CatalogObjectsOptions } from '@dsh-data-center/driver-sdk/runtime'
import type {
  ColumnMetadata, ForeignKeyInfo, IndexColumn, IndexInfo, NamespaceInfo, ObjectDescription,
  ObjectInfo, ObjectRef,
} from '@dsh-data-center/driver-sdk/wire'
import { deriveRowIdentity, groupRows } from '@dsh-data-center/driver-sdk/runtime'
import type { RunnerColumn } from './protocol.ts'

export interface CatalogQuery {
  readonly columns: readonly RunnerColumn[]
  readonly rows: readonly (readonly unknown[])[]
}
import { logicalTypeForNativeType } from './values.ts'
import { objectNotFoundError } from './errors.ts'
import { quoteIdentifier } from './dialect.ts'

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

export interface CatalogDeps {
  readonly defaultSchema: () => string
  readonly query: (sql: string, params: readonly (string | number | bigint | null | Uint8Array)[], signal: AbortSignal) => Promise<CatalogQuery>
}

export type SqliteCatalogFacet = CatalogFacet & Required<Pick<CatalogFacet, 'ddl' | 'search'>>

export function createCatalogFacet(deps: CatalogDeps): SqliteCatalogFacet {
  const defaultName = (): string => {
    const value = deps.defaultSchema()
    return value.length > 0 ? value : 'main'
  }
  const master = (schema: string): string => `${quoteIdentifier(schema)}.sqlite_master`

  const listObjects = async (schema: string, signal: AbortSignal): Promise<ObjectInfo[]> => {
    const result = await deps.query(
      `SELECT name, type FROM ${master(schema)} WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`,
      [], signal,
    )
    return recordsOf(result).map((record) => ({
      name: text(record.name),
      kind: record.type === 'view' ? 'view' as const : 'table' as const,
      schema,
    }))
  }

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
      return filterKinds(await listObjects(normalizeNamespace(namespace, defaultName()), signal), options)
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
      const singlePk = pkColumns.length === 1

      const columns: ColumnMetadata[] = columnRows.map((row, index) => {
        const name = text(row.name)
        const nativeType = text(row.type)
        const pk = integer(row.pk)
        const hidden = integer(row.hidden)
        const generated = hidden === 2 || hidden === 3
        const identity = kind === 'table' && !withoutRowid && singlePk && pk > 0 && nativeType.trim().toUpperCase() === 'INTEGER'
        return {
          name,
          ordinal: integer(row.cid, index) + 1,
          nativeType,
          logicalType: logicalTypeForNativeType(nativeType),
          nullable: integer(row.not_null) === 0 && pk === 0,
          editable: kind === 'table' && !generated && hidden !== 1,
          generated,
          identity,
        }
      })

      const indexes: IndexInfo[] = []
      // One correlated join instead of one IPC round trip per index: the child process is a separate
      // process, so every statement costs a full round trip.
      const infoRows = recordsOf(await deps.query(
        'SELECT il.seq AS index_seq, il.name AS index_name, il."unique" AS is_unique, il.origin AS origin, il.partial AS partial, '
        + 'ii.seqno AS seqno, ii.name AS column_name '
        + 'FROM pragma_index_list(?, ?) AS il JOIN pragma_index_info(il.name, ?) AS ii ORDER BY il.seq, ii.seqno',
        [ref.name, schema, schema], signal,
      ))
      for (const [indexName, parts] of groupRows(infoRows, (row) => text(row.index_name))) {
        const entry = parts[0]!
        const origin = text(entry.origin)
        const unique = integer(entry.is_unique) === 1
        const indexKind: IndexInfo['kind'] = origin === 'pk' ? 'primary' : unique ? 'unique' : 'nonUnique'
        // `pragma_index_info` lists key columns by `seqno` (0-based); an expression column reports no
        // name and is not a plain column reference. SQLite's index info declares no sort direction here.
        const indexColumns: IndexColumn[] = parts.flatMap((row, index) => {
          const name = text(row.column_name)
          return name.length === 0 ? [] : [{ name, position: integer(row.seqno, index) + 1 }]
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
        'SELECT id, seq, "table" AS ref_table, "from" AS from_col, "to" AS to_col FROM pragma_foreign_key_list(?, ?) ORDER BY id, seq',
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
        foreignKeys.push({
          name: `fk_${id}`, columns: fromColumns,
          references: { namespace: [schema], table: refTable, columns: referencedColumns as string[] },
        })
      }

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

      // Table-level CHECK constraints and triggers are not read yet; empty when none or unqueried.
      return {
        ref: { namespace: [schema], name: ref.name, kind }, kind, columns, indexes, foreignKeys, rowIdentity,
        checkConstraints: [], triggers: [],
      }
    },

    async ddl(ref: ObjectRef, signal: AbortSignal): Promise<string> {
      const schema = normalizeNamespace(ref.namespace, defaultName())
      const rows = recordsOf(await deps.query(
        `SELECT sql FROM ${master(schema)} WHERE name = ? AND type IN ('table', 'view')`, [ref.name], signal,
      ))
      const sql = rows[0]?.sql
      if (rows.length === 0) throw objectNotFoundError(ref.name)
      if (sql === null || sql === undefined) throw objectNotFoundError(ref.name)
      return String(sql)
    },

    async search(
      searchText: string, namespace: readonly string[] | undefined, limit: number, options: CatalogObjectsOptions, signal: AbortSignal,
    ): Promise<ObjectInfo[]> {
      const schema = normalizeNamespace(namespace, defaultName())
      const capped = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 10000) : 0
      if (capped === 0) return []
      const pattern = `%${escapeLike(searchText)}%`
      const result = await deps.query(
        `SELECT name, type FROM ${master(schema)} WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?`,
        [pattern, capped], signal,
      )
      return filterKinds(recordsOf(result).map((record) => ({
        name: text(record.name),
        kind: record.type === 'view' ? 'view' as const : 'table' as const,
        schema,
      })), options)
    },
  }
}
