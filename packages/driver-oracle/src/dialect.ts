import type { CellValue, DialectRuntime, EditBuildRequest, EditFacet, EditPlan, ObjectRef } from '@dsh-data-center/driver-sdk/runtime'
import { buildSimpleEdit, quoteIdentifier as quoteWith, type EditDialectHooks } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell } from '@dsh-data-center/driver-sdk/cells'
import { fault } from './errors.ts'

function quoteIdentifier(name: string): string {
  return quoteWith(name, '"')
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
    case 'bytes': return `HEXTORAW('${Buffer.from(bytesFromBase64Cell(value)).toString('hex')}')`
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
  literal,
}

const editHooks: EditDialectHooks = {
  quoteIdentifier, qualify,
  placeholder: (position) => oracleDialect.placeholder(position - 1),
  literal: (cell) => literal(cell),
  // `=` on a LOB raises ORA-00932; such columns take no part in the optimistic comparison.
  comparable: (column) => !/CLOB|BLOB|BFILE|JSON|XMLTYPE/i.test(column.nativeType.toUpperCase()),
  summarize: {
    insert: (target, columns) => `INSERT ${columns.length} value${columns.length === 1 ? '' : 's'} into ${target.qualified}`,
    update: (target, columns, key) => `UPDATE ${target.qualified} · ${columns.length} value${columns.length === 1 ? '' : 's'} · key ${key.join(', ')}`,
    delete: (target, key) => `DELETE FROM ${target.qualified} · key ${key.join(', ')}`,
  },
}

export const oracleEditFacet: EditFacet = {
  async build(request: EditBuildRequest): Promise<EditPlan> {
    return buildSimpleEdit(request, editHooks)
  },
}
