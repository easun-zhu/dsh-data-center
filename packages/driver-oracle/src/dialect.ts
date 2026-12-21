import type { BuiltStatement, CellValue, ColumnMetadata, DialectRuntime, EditBuildRequest, EditFacet, EditPlan, ObjectRef } from '@dsh-data-center/driver-sdk/runtime'
import { fault } from './errors.ts'

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function qualify(ref: ObjectRef): string {
  const parts = [...ref.namespace.filter((part) => part !== ''), ref.name]
  return parts.map(quoteIdentifier).join('.')
}

const DECIMAL = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function literal(value: CellValue): string {
  switch (value.kind) {
    case 'null': return 'NULL'
    case 'bool': return value.value ? '1' : '0'
    case 'number': return Number.isFinite(value.value) ? String(value.value) : faultNumber()
    case 'int64': return /^-?\d+$/.test(value.value) ? value.value : faultLiteral()
    case 'decimal': return DECIMAL.test(value.value) ? value.value : faultLiteral()
    case 'text': return `'${value.value.replaceAll("'", "''")}'`
    case 'bytes': return `HEXTORAW('${Buffer.from(value.base64, 'base64').toString('hex')}')`
    case 'temporal': {
      const text = value.value.replaceAll("'", "''")
      if (value.subtype === 'date') return `DATE '${text}'`
      if (value.subtype === 'time') return `TIMESTAMP '1970-01-01 ${text}'`
      if (value.subtype === 'timestamp' || value.subtype === 'timestamptz') return `TIMESTAMP '${text}'`
      return `'${text}'`
    }
    case 'json': return `'${JSON.stringify(value.value).replaceAll("'", "''")}'`
    case 'array': case 'opaque':
      throw fault('unsupported', 'DC-LITERAL-UNSUPPORTED', `A ${value.kind} value cannot be rendered as an Oracle SQL literal.`)
  }
}

function faultNumber(): never { throw fault('protocol', 'DC-LITERAL-NUMBER', 'A numeric literal is not finite.') }
function faultLiteral(): never { throw fault('protocol', 'DC-LITERAL-VALUE', 'The value is not a valid numeric literal.') }

export const oracleDialect: DialectRuntime = {
  quoteIdentifier,
  qualify,
  placeholder(index: number): string {
    const position = Math.trunc(index) + 1
    if (!Number.isFinite(position) || position < 1) throw fault('protocol', 'DC-BIND-INDEX', 'A bind placeholder index must be a non-negative integer.')
    return `:${position}`
  },
  paginateRead(sql: string, limit: number, offset: number): string {
    if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0) {
      throw fault('protocol', 'DC-PAGINATION', 'Pagination limit and offset must be non-negative integers.')
    }
    // Only used when a caller explicitly requests offset pagination; result.continue itself uses a
    // real cursor. Row limiting uses Oracle 12c+ syntax on a validated, already-split read statement.
    const base = sql.replace(/[\s;]+$/, '')
    return `${base}\nOFFSET ${offset} ROWS FETCH NEXT ${limit + 1} ROWS ONLY`
  },
  literal,
}

function requireIdentity(request: EditBuildRequest): readonly string[] {
  const identity = request.rowIdentity
  if (identity.kind === 'none' || identity.columns.length === 0) {
    throw fault('unsupported', 'DC-EDIT-NO-IDENTITY', 'This object has no row identity, so rows cannot be edited safely.')
  }
  return identity.columns
}

function editableColumns(request: EditBuildRequest): Map<string, ColumnMetadata> {
  return new Map(request.columns.map((column) => [column.name, column]))
}

function checkValueColumn(column: ColumnMetadata | undefined, name: string): ColumnMetadata {
  if (column === undefined) throw fault('protocol', 'DC-EDIT-UNKNOWN-COLUMN', `Column "${name}" is not present in the described object.`)
  if (column.generated || column.identity || !column.editable) throw fault('protocol', 'DC-EDIT-READONLY-COLUMN', `Column "${name}" is generated, identity or otherwise not editable.`)
  return column
}

function buildStatement(request: EditBuildRequest): BuiltStatement {
  const target = qualify(request.table)
  const columns = editableColumns(request)
  const params: CellValue[] = []
  const literals: string[] = []
  const bind = (value: CellValue): string => {
    params.push(value)
    literals.push(literal(value))
    return oracleDialect.placeholder(params.length - 1)
  }
  let sql: string
  let preview: string
  let summary: string

  const op = request.operation
  if (op.kind === 'insert') {
    const names = Object.keys(op.values)
    const chosen = request.columns.filter((column) => names.includes(column.name)).map((column) => ({ column, value: op.values[column.name]! }))
    if (chosen.length === 0) throw fault('protocol', 'DC-EDIT-EMPTY', 'An insert needs at least one editable column value.')
    if (names.some((name) => !request.columns.some((column) => column.name === name))) {
      const unknown = names.find((name) => !request.columns.some((column) => column.name === name))!
      throw fault('protocol', 'DC-EDIT-UNKNOWN-COLUMN', `Column "${unknown}" is not present in the described object.`)
    }
    for (const { column } of chosen) checkValueColumn(columns.get(column.name), column.name)
    const sqlBinds = chosen.map(({ value }) => bind(value))
    const previewBinds = chosen.map(({ value }) => literal(value))
    sql = `INSERT INTO ${target} (${chosen.map(({ column }) => quoteIdentifier(column.name)).join(', ')}) VALUES (${sqlBinds.join(', ')})`
    preview = `INSERT INTO ${target} (${chosen.map(({ column }) => quoteIdentifier(column.name)).join(', ')}) VALUES (${previewBinds.join(', ')})`
    summary = `INSERT ${chosen.length} value${chosen.length === 1 ? '' : 's'} into ${target}`
  } else if (op.kind === 'update') {
    const identity = requireIdentity(request)
    const names = Object.keys(op.values)
    if (names.length === 0) throw fault('protocol', 'DC-EDIT-EMPTY', 'An update needs at least one value.')
    for (const name of Object.keys(op.key)) {
      if (!request.columns.some((column) => column.name === name)) throw fault('protocol', 'DC-EDIT-UNKNOWN-COLUMN', `Column "${name}" is not present in the described object.`)
    }
    const set: string[] = []
    for (const column of request.columns) {
      if (!names.includes(column.name)) continue
      checkValueColumn(column, column.name)
      const value = op.values[column.name]!
      set.push(`${quoteIdentifier(column.name)} = ${bind(value)}`)
    }
    if (set.length !== names.length) {
      const unknown = names.find((name) => !request.columns.some((column) => column.name === name))!
      throw fault('protocol', 'DC-EDIT-UNKNOWN-COLUMN', `Column "${unknown}" is not present in the described object.`)
    }
    const where = identity.map((name) => {
      if (!(name in op.key)) throw fault('protocol', 'DC-EDIT-MISSING-KEY', `The row key is missing identity column "${name}".`)
      return `${quoteIdentifier(name)} = ${bind(op.key[name]!)}`
    }).join(' AND ')
    sql = `UPDATE ${target} SET ${set.join(', ')} WHERE ${where}`
    preview = `UPDATE ${target} SET ${request.columns.filter((column) => names.includes(column.name)).map((column) => `${quoteIdentifier(column.name)} = ${literal(op.values[column.name]!)}`).join(', ')} WHERE ${identity.map((name) => `${quoteIdentifier(name)} = ${literal(op.key[name]!)}`).join(' AND ')}`
    summary = `UPDATE ${target} · ${set.length} value${set.length === 1 ? '' : 's'} · key ${identity.join(', ')}`
  } else {
    const identity = requireIdentity(request)
    for (const name of Object.keys(op.key)) {
      if (!request.columns.some((column) => column.name === name)) throw fault('protocol', 'DC-EDIT-UNKNOWN-COLUMN', `Column "${name}" is not present in the described object.`)
    }
    const where = identity.map((name) => {
      if (!(name in op.key)) throw fault('protocol', 'DC-EDIT-MISSING-KEY', `The row key is missing identity column "${name}".`)
      return `${quoteIdentifier(name)} = ${bind(op.key[name]!)}`
    }).join(' AND ')
    sql = `DELETE FROM ${target} WHERE ${where}`
    preview = `DELETE FROM ${target} WHERE ${identity.map((name) => `${quoteIdentifier(name)} = ${literal(op.key[name]!)}`).join(' AND ')}`
    summary = `DELETE FROM ${target} · key ${identity.join(', ')}`
  }
  return { sql, params, preview, summary }
}

export const oracleEditFacet: EditFacet = {
  async build(request: EditBuildRequest): Promise<EditPlan> {
    return { statements: [buildStatement(request)] }
  },
}
