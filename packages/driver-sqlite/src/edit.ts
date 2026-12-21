/** Parameterised INSERT/UPDATE/DELETE builder for the data-edit facet. */
import type { DialectRuntime, EditFacet } from '@dsh-data-center/driver-sdk/runtime'
import type {
  BuiltStatement, CellValue, ColumnMetadata, EditBuildRequest, EditOperation, EditPlan,
} from '@dsh-data-center/driver-sdk/wire'
import { protocolError, unsupportedError } from './errors.ts'

function columnMap(columns: readonly ColumnMetadata[]): Map<string, ColumnMetadata> {
  return new Map(columns.map((column) => [column.name, column]))
}

function rowIdentityColumns(request: EditBuildRequest, operation: EditOperation & { readonly key: Readonly<Record<string, CellValue>> }): readonly string[] {
  const identity = request.rowIdentity
  if (identity === undefined || identity === null || identity.kind === 'none' || identity.columns.length === 0) {
    throw unsupportedError(`表 "${request.table.name}" 没有稳定的行标识，无法生成 ${operation.kind.toUpperCase()} 语句。`, 'DC_EDIT_NO_ROW_IDENTITY')
  }
  const keys = Object.keys(operation.key)
  const expected = identity.columns
  if (keys.length !== expected.length || !expected.every((name) => Object.prototype.hasOwnProperty.call(operation.key, name))) {
    throw protocolError('The edit key must exactly match the row identity columns.')
  }
  return expected
}

export function buildEditPlan(dialect: DialectRuntime, request: EditBuildRequest): EditPlan {
  const tableSql = dialect.qualify(request.table)
  const tableName = request.table.name
  const columns = columnMap(request.columns ?? [])
  const sql: string[] = []
  const preview: string[] = []
  const params: CellValue[] = []
  const raw = (text: string): void => { sql.push(text); preview.push(text) }
  const bind = (cell: CellValue, column: ColumnMetadata | undefined): void => {
    sql.push('?')
    preview.push(dialect.literal(cell, column))
    params.push(cell)
  }
  const identifier = (name: string): string => dialect.quoteIdentifier(name)
  const operation = request.operation

  let summary: string
  switch (operation.kind) {
    case 'insert': {
      const entries = Object.entries(operation.values) as [string, CellValue][]
      if (entries.length === 0) throw protocolError('An INSERT needs at least one value.')
      raw(`INSERT INTO ${tableSql} (`)
      entries.forEach(([name], index) => { if (index > 0) raw(', '); raw(identifier(name)) })
      raw(') VALUES (')
      entries.forEach(([name, cell], index) => {
        if (index > 0) raw(', ')
        bind(cell, columns.get(name))
      })
      raw(')')
      summary = `向表 ${tableName} 插入 1 行（${entries.length} 列）`
      break
    }
    case 'update': {
      const entries = Object.entries(operation.values) as [string, CellValue][]
      if (entries.length === 0) throw protocolError('An UPDATE needs at least one changed value.')
      const keyColumns = rowIdentityColumns(request, operation)
      raw(`UPDATE ${tableSql} SET `)
      entries.forEach(([name, cell], index) => {
        if (index > 0) raw(', ')
        raw(`${identifier(name)} = `)
        bind(cell, columns.get(name))
      })
      raw(' WHERE ')
      keyColumns.forEach((name, index) => {
        if (index > 0) raw(' AND ')
        raw(`${identifier(name)} = `)
        bind(operation.key[name] as CellValue, columns.get(name))
      })
      summary = `更新表 ${tableName} 的 ${entries.length} 列（定位 1 行）`
      break
    }
    case 'delete': {
      const keyColumns = rowIdentityColumns(request, operation)
      raw(`DELETE FROM ${tableSql} WHERE `)
      keyColumns.forEach((name, index) => {
        if (index > 0) raw(' AND ')
        raw(`${identifier(name)} = `)
        bind(operation.key[name] as CellValue, columns.get(name))
      })
      summary = `删除表 ${tableName} 的 1 行`
      break
    }
    default:
      throw unsupportedError(`Unsupported edit operation "${String((operation as { kind?: unknown }).kind)}".`, 'DC_EDIT_OPERATION')
  }

  const statement: BuiltStatement = { sql: sql.join(''), params, preview: preview.join(''), summary }
  return { statements: [statement] }
}

export function createEditFacet(dialect: DialectRuntime): EditFacet {
  return { async build(request: EditBuildRequest): Promise<EditPlan> { return buildEditPlan(dialect, request) } }
}
