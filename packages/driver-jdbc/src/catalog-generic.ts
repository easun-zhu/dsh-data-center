/**
 * The generic catalog (design §6.7): everything JDBC `DatabaseMetaData` can answer, through the
 * bridge's `metadata` frames — no product SQL. Namespaces are the driver's schemas (catalogs when
 * it has none); objects are the tables / views / sequences / synonyms it reports; a description is
 * its columns plus the primary key, the other indexes, the foreign keys and the row identity the
 * SDK derives from them. Routines are the procedures / functions the driver catalogues. Presets
 * that reuse a native pack replace this facet with that pack's own catalog SQL.
 */
import type { CatalogFacet } from '@dsh-data-center/driver-sdk/runtime'
import { deriveRowIdentity } from '@dsh-data-center/driver-sdk/runtime'
import type { ColumnMetadata, ForeignKeyInfo, IndexInfo, NamespaceInfo, ObjectDescription, ObjectInfo, ObjectKind, RoutineInfo } from '@dsh-data-center/driver-sdk/wire'
import type { MetadataOp, MetadataReply, PlainValue } from './protocol.ts'
import { objectNotFoundError } from './errors.ts'
import { logicalTypeForJdbcType, plainValueOf } from './values.ts'

export interface GenericCatalogDeps {
  /** Runs one metadata op on the session's connection. */
  metadata(request: { readonly op: MetadataOp; readonly schema?: string; readonly table?: string; readonly kinds?: readonly string[] }, signal?: AbortSignal): Promise<MetadataReply>
  /** The schema browsed when the caller names none: the connection's default schema, else the user's own. */
  defaultSchema(): string | undefined
}

type Row = Record<string, string | number | boolean | null>
interface Table { readonly columns: readonly string[]; readonly rows: readonly (readonly PlainValue[])[] }

const KIND_TYPES: Readonly<Record<string, string>> = {
  table: 'TABLE', view: 'VIEW', 'materialized-view': 'MATERIALIZED VIEW', 'foreign-table': 'FOREIGN TABLE', sequence: 'SEQUENCE', synonym: 'SYNONYM',
}
const TYPE_KINDS: Readonly<Record<string, ObjectKind>> = {
  TABLE: 'table', 'SYSTEM TABLE': 'table', 'LOCAL TEMPORARY': 'table', 'GLOBAL TEMPORARY': 'table', VIEW: 'view', 'SYSTEM VIEW': 'view',
  'BASE TABLE': 'table', 'TABLE LINK': 'foreign-table', 'EXTERNAL': 'foreign-table',
  'MATERIALIZED VIEW': 'materialized-view', 'FOREIGN TABLE': 'foreign-table', SEQUENCE: 'sequence', SYNONYM: 'synonym', ALIAS: 'synonym',
}

function tableOf(reply: MetadataReply, key?: string): Table {
  const source = key === undefined ? reply : (reply as Record<string, unknown>)[key]
  if (typeof source !== 'object' || source === null || !('rows' in source)) return { columns: [], rows: [] }
  return source as Table
}

function rowsOf(table: Table): Row[] {
  return table.rows.map((row) => Object.fromEntries(table.columns.map((column, index) => [column.toUpperCase(), plainValueOf(row[index]!)])))
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)
const yes = (value: unknown): boolean => value === 'YES' || value === true || value === 1

export function createGenericCatalogFacet(deps: GenericCatalogDeps): CatalogFacet {
  const schemaOf = (namespace: readonly string[]): string | undefined => namespace[0] ?? deps.defaultSchema()

  async function namespaces(): Promise<NamespaceInfo[]> {
    const reply = await deps.metadata({ op: 'namespaces' })
    const fallback = deps.defaultSchema()
    const schemaNames = [...new Set(rowsOf(tableOf(reply, 'schemas')).map((row) => text(row['TABLE_SCHEM'])).filter((name): name is string => name !== undefined))]
    const catalogNames = [...new Set(((reply as { catalogs?: readonly PlainValue[] }).catalogs ?? []).map((value) => text(value)).filter((name): name is string => name !== undefined))]
    const names = schemaNames.length > 0 ? schemaNames : catalogNames
    if (names.length === 0) return fallback === undefined ? [] : [{ path: [fallback], isDefault: true }]
    return names.map((name) => ({ path: [name], ...(name === fallback ? { isDefault: true } : {}) }))
  }

  async function objects(namespace: readonly string[], kinds: readonly ObjectKind[]): Promise<ObjectInfo[]> {
    const types = kinds.length === 0 ? ['TABLE', 'VIEW', 'MATERIALIZED VIEW', 'FOREIGN TABLE', 'SEQUENCE', 'SYNONYM'] : kinds.map((kind) => KIND_TYPES[kind] ?? kind.toUpperCase())
    const rows = rowsOf(tableOf(await deps.metadata({ op: 'objects', schema: schemaOf(namespace), kinds: types })))
    return rows.map((row) => ({
      name: String(row['TABLE_NAME'] ?? ''),
      kind: TYPE_KINDS[String(row['TABLE_TYPE'] ?? '').toUpperCase()] ?? 'other',
      ...(text(row['TABLE_SCHEM']) === undefined ? {} : { schema: text(row['TABLE_SCHEM']) }),
      ...(text(row['REMARKS']) === undefined ? {} : { comment: text(row['REMARKS']) }),
    })).filter((info) => info.name !== '')
  }

  async function describe(ref: { readonly namespace: readonly string[]; readonly name: string; readonly kind?: ObjectKind }): Promise<ObjectDescription> {
    const schema = schemaOf(ref.namespace)
    const reply = await deps.metadata({ op: 'describe', schema, table: ref.name })
    const columnRows = rowsOf(tableOf(reply)).sort((a, b) => Number(a['ORDINAL_POSITION'] ?? 0) - Number(b['ORDINAL_POSITION'] ?? 0))
    if (columnRows.length === 0) throw objectNotFoundError(ref.name)
    const columns: ColumnMetadata[] = columnRows.map((row, index) => {
      const nativeType = String(row['TYPE_NAME'] ?? '')
      const generated = yes(row['IS_GENERATEDCOLUMN']) || yes(row['IS_AUTOINCREMENT'])
      return {
        name: String(row['COLUMN_NAME'] ?? ''),
        ordinal: index + 1,
        nativeType,
        logicalType: logicalTypeForJdbcType(Number(row['DATA_TYPE'] ?? 1111), nativeType),
        nullable: row['NULLABLE'] !== 0 && row['NULLABLE'] !== false,
        editable: !generated,
        generated,
        identity: yes(row['IS_AUTOINCREMENT']),
        ...(typeof row['COLUMN_SIZE'] === 'number' ? { precision: row['COLUMN_SIZE'] } : {}),
        ...(typeof row['DECIMAL_DIGITS'] === 'number' ? { scale: row['DECIMAL_DIGITS'] } : {}),
        ...(text(row['COLUMN_DEF']) === undefined ? {} : { defaultValue: text(row['COLUMN_DEF']) }),
        ...(text(row['REMARKS']) === undefined ? {} : { comment: text(row['REMARKS']) }),
        source: { table: ref.name, column: String(row['COLUMN_NAME'] ?? '') },
      }
    })
    const primary = rowsOf(tableOf(reply, 'primaryKey')).sort((a, b) => Number(a['KEY_SEQ'] ?? 0) - Number(b['KEY_SEQ'] ?? 0))
    const indexes: IndexInfo[] = primary.length === 0
      ? []
      : [{ name: text(primary[0]!['PK_NAME']) ?? 'PRIMARY', kind: 'primary', columns: primary.map((row, position) => ({ name: String(row['COLUMN_NAME'] ?? ''), position })) }]
    const foreignKeys: ForeignKeyInfo[] = []
    // Index and foreign-key metadata is optional: a driver without getIndexInfo still describes its columns.
    const indexReply = await deps.metadata({ op: 'indexes', schema, table: ref.name }).catch(() => undefined)
    if (indexReply !== undefined) {
      const byName = new Map<string, { name: string; nonUnique: boolean; columns: { name: string; position: number }[] }>()
      for (const row of rowsOf(tableOf(indexReply))) {
        const name = text(row['INDEX_NAME'])
        if (name === undefined) continue // tableIndexStatistic rows carry no index
        const entry = byName.get(name) ?? { name, nonUnique: row['NON_UNIQUE'] === true || row['NON_UNIQUE'] === 1, columns: [] }
        entry.columns.push({ name: String(row['COLUMN_NAME'] ?? ''), position: Number(row['ORDINAL_POSITION'] ?? entry.columns.length) })
        byName.set(name, entry)
      }
      const primaryColumns = primary.map((row) => String(row['COLUMN_NAME'] ?? ''))
      for (const index of byName.values()) {
        const names = index.columns.map((column) => column.name)
        if (names.some((name) => name === '')) continue
        if (names.length === primaryColumns.length && names.every((name, position) => name === primaryColumns[position])) continue
        indexes.push({ name: index.name, kind: index.nonUnique ? 'nonUnique' : 'unique', columns: index.columns })
      }
      const imports = rowsOf(tableOf(indexReply, 'imports'))
      const importedSchema = text(imports[0]?.['PKTABLE_SCHEM'])
      for (const row of imports) {
        const name = text(row['FK_NAME']) ?? `${ref.name}_fk_${foreignKeys.length + 1}`
        const existing = foreignKeys.find((key) => key.name === name)
        const references: { namespace: string[]; table: string; columns: string[] } = { namespace: importedSchema === undefined ? [] : [importedSchema], table: String(row['PKTABLE_NAME'] ?? ''), columns: [String(row['PKCOLUMN_NAME'] ?? '')] }
        if (existing === undefined) foreignKeys.push({ name, columns: [String(row['FKCOLUMN_NAME'] ?? '')], references })
        else foreignKeys[foreignKeys.indexOf(existing)] = { ...existing, columns: [...existing.columns, String(row['FKCOLUMN_NAME'] ?? '')], references: { ...existing.references, columns: [...existing.references.columns, String(row['PKCOLUMN_NAME'] ?? '')] } }
      }
    }
    const { rowIdentity, rowIdentityCandidates } = deriveRowIdentity(indexes, columns)
    return {
      ref, kind: ref.kind ?? 'table', columns, indexes, foreignKeys, rowIdentity,
      ...(rowIdentityCandidates.length === 0 ? {} : { rowIdentityCandidates }),
      checkConstraints: [], triggers: [],
    }
  }

  async function routines(namespace: readonly string[], kinds: readonly ObjectKind[]): Promise<RoutineInfo[]> {
    const reply = await deps.metadata({ op: 'routines', schema: schemaOf(namespace) })
    const wanted = new Set(kinds.length === 0 ? ['procedure', 'function'] : kinds)
    const routines: RoutineInfo[] = []
    if (wanted.has('procedure')) {
      for (const row of rowsOf(tableOf(reply, 'procedures'))) routines.push({ namespace, name: String(row['PROCEDURE_NAME'] ?? ''), kind: 'procedure' })
    }
    if (wanted.has('function')) {
      for (const row of rowsOf(tableOf(reply, 'functions'))) routines.push({ namespace, name: String(row['FUNCTION_NAME'] ?? ''), kind: 'function' })
    }
    return routines.filter((routine) => routine.name !== '')
  }

  return {
    namespaces,
    objects: async (namespace, options) => objects(namespace, options.kinds ?? []),
    describe: async (ref) => describe(ref),
    routines: async (namespace, options) => routines(namespace, (options.kinds ?? []) as readonly ObjectKind[]),
    search: async (query, namespace, limit, options) => {
      const needle = query.toLowerCase()
      const all = await objects(namespace ?? [], options.kinds ?? [])
      return all.filter((info) => info.name.toLowerCase().includes(needle) || (info.comment ?? '').toLowerCase().includes(needle)).slice(0, Math.max(1, limit))
    },
  }
}
