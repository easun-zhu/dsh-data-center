/** SQLite catalog facet: sqlite_master + table-valued PRAGMA functions with bound parameters. */
import type { CatalogFacet } from '@dsh-data-center/driver-sdk/runtime'
import type {
  ColumnMetadata, ForeignKeyInfo, IndexInfo, NamespaceInfo, ObjectDescription,
  ObjectInfo, ObjectRef, RowIdentity,
} from '@dsh-data-center/driver-sdk/wire'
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
      return names.map((name) => ({ name, isDefault: name === fallback }))
    },

    async objects(namespace: readonly string[], signal: AbortSignal): Promise<ObjectInfo[]> {
      return listObjects(normalizeNamespace(namespace, defaultName()), signal)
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
      const listRows = recordsOf(await deps.query(
        'SELECT seq, name, "unique" AS is_unique, origin, partial FROM pragma_index_list(?, ?) ORDER BY seq', [ref.name, schema], signal,
      ))
      for (const entry of listRows) {
        const indexName = text(entry.name)
        const infoRows = recordsOf(await deps.query(
          'SELECT seqno, cid, name FROM pragma_index_info(?, ?) ORDER BY seqno', [indexName, schema], signal,
        ))
        const origin = text(entry.origin)
        const unique = integer(entry.is_unique) === 1
        const indexKind: IndexInfo['kind'] = origin === 'pk' ? 'primary' : unique ? 'unique' : 'nonUnique'
        const indexColumns = infoRows.map((row) => text(row.name)).filter((name) => name.length > 0)
        indexes.push({
          name: indexName, kind: indexKind, columns: indexColumns, method: 'BTREE',
          ...(integer(entry.partial) === 1 ? { partial: true } : {}),
        })
      }
      if (!indexes.some((index) => index.kind === 'primary') && pkColumns.length > 0) {
        indexes.unshift({ name: 'PRIMARY', kind: 'primary', columns: pkColumns, method: 'BTREE' })
      }

      const foreignKeys: ForeignKeyInfo[] = []
      const fkRows = recordsOf(await deps.query(
        'SELECT id, seq, "table" AS ref_table, "from" AS from_col, "to" AS to_col FROM pragma_foreign_key_list(?, ?) ORDER BY id, seq',
        [ref.name, schema], signal,
      ))
      const fkGroups = new Map<number, Record<string, unknown>[]>()
      for (const row of fkRows) {
        const id = integer(row.id)
        const group = fkGroups.get(id)
        if (group === undefined) fkGroups.set(id, [row])
        else group.push(row)
      }
      for (const [id, rows] of [...fkGroups.entries()].sort((left, right) => left[0] - right[0])) {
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

      let rowIdentity: RowIdentity
      if (pkColumns.length > 0) rowIdentity = { kind: 'primary-key', columns: pkColumns }
      else if (kind === 'view' || withoutRowid) rowIdentity = { kind: 'none', columns: [] }
      else {
        const lowerNames = new Set(columns.map((column) => column.name.toLowerCase()))
        const alias = ['rowid', '_rowid_', 'oid'].find((candidate) => !lowerNames.has(candidate))
        rowIdentity = alias === undefined ? { kind: 'none', columns: [] } : { kind: 'rowid', columns: [alias] }
      }
      // rowid is a real hidden column. Expose its metadata when it is the row identity so Host
      // edit validation and the workbench can type and bind the key like any other column.
      if (rowIdentity.kind === 'rowid') {
        columns.push({
          name: rowIdentity.columns[0] as string, ordinal: columns.length + 1, nativeType: 'INTEGER', logicalType: 'integer',
          nullable: false, editable: false, generated: false, identity: true,
        })
      }

      return { ref: { namespace: [schema], name: ref.name, kind }, kind, columns, indexes, foreignKeys, rowIdentity }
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

    async search(searchText: string, namespace: readonly string[] | undefined, limit: number, signal: AbortSignal): Promise<ObjectInfo[]> {
      const schema = normalizeNamespace(namespace, defaultName())
      const capped = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 10000) : 0
      if (capped === 0) return []
      const pattern = `%${escapeLike(searchText)}%`
      const result = await deps.query(
        `SELECT name, type FROM ${master(schema)} WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?`,
        [pattern, capped], signal,
      )
      return recordsOf(result).map((record) => ({
        name: text(record.name),
        kind: record.type === 'view' ? 'view' as const : 'table' as const,
        schema,
      }))
    },
  }
}
