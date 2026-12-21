/** Parameterised INSERT/UPDATE/DELETE built only from row identity columns. */
import type { DialectRuntime, EditFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { BuiltStatement, CellValue, ColumnMetadata, EditBuildRequest, EditPlan, EditOperation } from '@dsh-data-center/driver-sdk/wire'
import { makeDriverError } from './errors.ts'
import { postgresDialect as postgresDialectForEdit } from './dialect.ts'

function invalid(message: string): never {
  throw makeDriverError('unsupported', message, { driverCode: 'DC_EDIT_INVALID', retryable: false })
}

function entriesOf(record: Readonly<Record<string, CellValue>>): [string, CellValue][] { return Object.entries(record) }

export function buildEditPlan(request: EditBuildRequest, dialect: DialectRuntime): EditPlan {
  const columns = new Map(request.columns.map((column) => [column.name, column]))
  const statementOf = (operation: EditOperation): BuiltStatement => {
    const qualified = dialect.qualify(request.table)
    const columnOf = (name: string, requireEditable: boolean): ColumnMetadata => {
      const column = columns.get(name)
      if (column === undefined) invalid(`Column "${name}" does not exist in the described table.`)
      if (requireEditable && (!column.editable || column.generated)) invalid(`Column "${name}" is not editable.`)
      return column
    }
    const identity = (): string[] => {
      if (request.rowIdentity.kind === 'none' || request.rowIdentity.columns.length === 0) invalid('This table has no stable row identity; edits need a primary or non-null unique key.')
      return [...request.rowIdentity.columns]
    }
    if (operation.kind === 'insert') {
      const entries = entriesOf(operation.values)
      if (entries.length === 0) invalid('An INSERT needs at least one value.')
      for (const [name] of entries) columnOf(name, true)
      const params = entries.map(([, cell]) => cell)
      const columnsSql = entries.map(([name]) => dialect.quoteIdentifier(name))
      const valuesSql = params.map((_, index) => dialect.placeholder(index + 1))
      const valuesPreview = entries.map(([name, cell]) => dialect.literal(cell, columns.get(name)))
      return {
        sql: `INSERT INTO ${qualified} (${columnsSql.join(', ')}) VALUES (${valuesSql.join(', ')})`,
        params,
        preview: `INSERT INTO ${qualified} (${columnsSql.join(', ')}) VALUES (${valuesPreview.join(', ')})`,
        summary: `插入 ${qualified}（${entries.length} 列）`,
      }
    }

    const identityColumns = identity()
    if (operation.kind === 'update') {
      const updates = entriesOf(operation.values)
      if (updates.length === 0) invalid('An UPDATE needs at least one value to change.')
      for (const [name] of updates) columnOf(name, true)
      const keyNames = Object.keys(operation.key)
      if (keyNames.length !== identityColumns.length || !identityColumns.every((name) => Object.prototype.hasOwnProperty.call(operation.key, name))) {
        invalid('The edit key must contain exactly the row identity columns.')
      }
      for (const name of keyNames) {
        if (!identityColumns.includes(name)) invalid(`Column "${name}" is not part of the row identity.`)
        columnOf(name, false)
      }
      const params: CellValue[] = []
      const setSql: string[] = []
      const setPreview: string[] = []
      for (const [name, cell] of updates) {
        params.push(cell)
        const column = columns.get(name)
        setSql.push(`${dialect.quoteIdentifier(name)} = ${dialect.placeholder(params.length)}`)
        setPreview.push(`${dialect.quoteIdentifier(name)} = ${dialect.literal(cell, column)}`)
      }
      const whereSql: string[] = []
      const wherePreview: string[] = []
      for (const name of identityColumns) {
        const cell = operation.key[name]
        if (cell === undefined) invalid(`The edit key is missing row identity column "${name}".`)
        const quoted = dialect.quoteIdentifier(name)
        if (cell.kind === 'null') {
          whereSql.push(`${quoted} IS NULL`)
          wherePreview.push(`${quoted} IS NULL`)
        } else {
          params.push(cell)
          whereSql.push(`${quoted} = ${dialect.placeholder(params.length)}`)
          wherePreview.push(`${quoted} = ${dialect.literal(cell, columns.get(name))}`)
        }
      }
      return {
        sql: `UPDATE ${qualified} SET ${setSql.join(', ')} WHERE ${whereSql.join(' AND ')}`,
        params,
        preview: `UPDATE ${qualified} SET ${setPreview.join(', ')} WHERE ${wherePreview.join(' AND ')}`,
        summary: `更新 ${qualified}（${updates.length} 列）`,
      }
    }

    const keyNames = Object.keys(operation.key)
    if (keyNames.length !== identityColumns.length || !identityColumns.every((name) => Object.prototype.hasOwnProperty.call(operation.key, name))) {
      invalid('The edit key must contain exactly the row identity columns.')
    }
    for (const name of keyNames) {
      if (!identityColumns.includes(name)) invalid(`Column "${name}" is not part of the row identity.`)
      columnOf(name, false)
    }
    const params: CellValue[] = []
    const whereSql: string[] = []
    const wherePreview: string[] = []
    for (const name of identityColumns) {
      const cell = operation.key[name]
      if (cell === undefined) invalid(`The edit key is missing row identity column "${name}".`)
      const quoted = dialect.quoteIdentifier(name)
      if (cell.kind === 'null') {
        whereSql.push(`${quoted} IS NULL`)
        wherePreview.push(`${quoted} IS NULL`)
      } else {
        params.push(cell)
        whereSql.push(`${quoted} = ${dialect.placeholder(params.length)}`)
        wherePreview.push(`${quoted} = ${dialect.literal(cell, columns.get(name))}`)
      }
    }
    return {
      sql: `DELETE FROM ${qualified} WHERE ${whereSql.join(' AND ')}`,
      params,
      preview: `DELETE FROM ${qualified} WHERE ${wherePreview.join(' AND ')}`,
      summary: `删除 ${qualified}（键 ${identityColumns.length} 列）`,
    }
  }
  return { statements: [statementOf(request.operation)] }
}

export const postgresEditFacet: EditFacet = {
  build: async (request) => buildEditPlan(request, postgresDialectForEdit),
}
