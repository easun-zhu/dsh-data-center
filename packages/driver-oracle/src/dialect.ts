import type { CellValue, ColumnMetadata, DialectRuntime, EditBuildRequest, EditFacet, EditPlan, ObjectRef } from '@dsh-data-center/driver-sdk/runtime'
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

function literal(value: CellValue): string | undefined {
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
    // No faithful literal for arrays, opaque native values or the IEEE specials: the exporter skips them.
    case 'float-special': case 'array': case 'opaque': return undefined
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

/**
 * node-oracledb may hand back DATE/TIMESTAMP as JS Date (sub-millisecond fractions lost),
 * NUMBER/FLOAT as JS number (large integers and decimals rounded) and RAW/BLOB as bytes. Binding
 * those read values back cannot be trusted to reproduce the stored value, so they must not widen
 * the optimistic `WHERE`: only plain character and boolean columns take part. LOBs, LONG, JSON and
 * XMLTYPE are also excluded because `=` is unsupported or their textual form is not faithful.
 */
export function oracleComparable(column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): boolean {
  if (column.logicalType !== 'text' && column.logicalType !== 'bool') return false
  const nativeType = column.nativeType.trim().toUpperCase()
  if (/^(?:TIMESTAMP|DATE\b|INTERVAL\b|NUMBER\b|NUMERIC\b|DECIMAL\b|DEC\b|FLOAT\b|REAL\b|BINARY_|RAW\b|LONG\b)/.test(nativeType)) return false
  return !/(?:N?CLOB|BLOB|BFILE|JSON|XMLTYPE)\b/.test(nativeType)
}

const editHooks: EditDialectHooks = {
  quoteIdentifier, qualify,
  placeholder: (position) => oracleDialect.placeholder(position - 1),
  literal: (cell) => literal(cell),
  comparable: oracleComparable,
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
