/** Oracle quoting, literals and edit builders independent of the physical transport. */
import type { CellValue, ColumnMetadata, DialectRuntime, EditBuildRequest, EditFacet, EditPlan, ObjectRef } from '@dsh-data-center/driver-sdk/runtime'
import { buildBatchInsert, buildSimpleEdit, quoteIdentifier as quoteWith, type EditDialectHooks } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell } from '@dsh-data-center/driver-sdk/cells'
import { fault } from './errors.ts'
import { oracleIntervalLiteral } from './values.ts'

function quoteIdentifier(name: string): string {
  return quoteWith(name, '"')
}

function qualify(ref: ObjectRef): string {
  const parts = [...ref.namespace.filter((part) => part !== ''), ref.name]
  return parts.map(quoteIdentifier).join('.')
}

const DECIMAL = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/** `TIMESTAMP '2024-01-01 12:00:00.5 +08:00'`: an ISO `T` separator and `Z` are spelled the way Oracle's literal grammar reads them. */
export function oracleTimestampLiteral(value: string, withZone: boolean): string {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,9})?)\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(value.trim())
  if (match === null) return `TIMESTAMP '${value.replaceAll("'", "''")}'`
  const zone = match[3] === undefined ? '' : match[3]!.toUpperCase() === 'Z' ? ' +00:00' : ` ${match[3]!.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')}`
  return `TIMESTAMP '${match[1]} ${match[2]}${withZone ? zone : ''}'`
}

/**
 * PostgreSQL interval text (`1 day 02:03:04`, `1 year 6 mons`) as Oracle's `INTERVAL '…' DAY TO
 * SECOND` / `YEAR TO MONTH` literal; undefined when the text spells a mixed-sign interval neither
 * product writes as one literal.
 */
export function oracleIntervalSqlLiteral(text: string): string | undefined {
  const value = oracleIntervalLiteral(text)
  if (value === undefined) return undefined
  return /^[-+]?\d+-\d+$/.test(value) ? `INTERVAL '${value}' YEAR TO MONTH` : `INTERVAL '${value}' DAY TO SECOND`
}

/** Native Oracle floating-point constants: SQL has no bare NaN / Infinity numeric literal. */
function floatSpecialLiteral(value: Extract<CellValue, { kind: 'float-special' }>['value'], column?: ColumnMetadata): string {
  const single = column !== undefined && /\bBINARY_FLOAT\b/i.test(column.nativeType) && !/\bBINARY_DOUBLE\b/i.test(column.nativeType)
  const type = single ? 'BINARY_FLOAT' : 'BINARY_DOUBLE'
  if (value === 'NaN') return `${type}_NAN`
  return value === 'Infinity' ? `${type}_INFINITY` : `-${type}_INFINITY`
}

export function literal(value: CellValue, column?: ColumnMetadata): string | undefined {
  switch (value.kind) {
    case 'null': return 'NULL'
    case 'bool': return value.value ? '1' : '0'
    case 'number': return Number.isFinite(value.value) ? String(value.value) : faultNumber()
    case 'float-special': return floatSpecialLiteral(value.value, column)
    case 'int64': return /^-?\d+$/.test(value.value) ? value.value : faultLiteral()
    case 'decimal': return DECIMAL.test(value.value) ? value.value : faultLiteral()
    case 'text': return value.truncated === true ? undefined : `'${value.value.replaceAll("'", "''")}'`
    case 'bytes': return value.truncated === true ? undefined : `HEXTORAW('${Buffer.from(bytesFromBase64Cell(value)).toString('hex')}')`
    case 'temporal': {
      if (value.subtype === 'interval') return oracleIntervalSqlLiteral(value.value)
      if (value.subtype === 'date') return `DATE '${value.value.replaceAll("'", "''")}'`
      if (value.subtype === 'time') return oracleTimestampLiteral(`1970-01-01 ${value.value}`, false)
      return oracleTimestampLiteral(value.value, value.subtype === 'timestamptz')
    }
    case 'json': return `'${value.raw.replaceAll("'", "''")}'`
    // No faithful literal for arrays, opaque native values or a value cut at maxCellBytes: the exporter skips them.
    case 'array': case 'opaque': return undefined
  }
}

function faultNumber(): never { throw fault('protocol', 'DC-LITERAL-NUMBER', 'A numeric literal is not finite.') }
function faultLiteral(): never { throw fault('protocol', 'DC-LITERAL-VALUE', 'The value is not a valid numeric literal.') }

export const oracleDialect: DialectRuntime = {
  quoteIdentifier,
  qualify,
  placeholder(index: number): string {
    if (!Number.isInteger(index) || index < 1) throw fault('protocol', 'DC-BIND-INDEX', 'A bind placeholder index must be a positive integer.')
    return `:${index}`
  },
  literal,
}

/**
 * Columns whose read value binds back exactly and compares with `=`: character data, booleans, the
 * NUMBER family (fetched as Oracle's exact text) and RAW (exact bytes). DATE / TIMESTAMP arrive as a
 * JS `Date` with millisecond precision and cannot reproduce a stored microsecond value; LOBs, LONG,
 * JSON and XMLTYPE either do not support `=` or have no faithful textual form.
 */
export function oracleComparable(column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): boolean {
  if (column.logicalType === 'text' || column.logicalType === 'bool') {
    const nativeType = column.nativeType.trim().toUpperCase()
    if (/^(?:TIMESTAMP|DATE\b|INTERVAL\b)/.test(nativeType)) return false
    return !/(?:N?CLOB|BLOB|BFILE|JSON|XMLTYPE|LONG\b)/.test(nativeType)
  }
  if (column.logicalType === 'decimal' || column.logicalType === 'number' || column.logicalType === 'integer') return /^(?:NUMBER|FLOAT|BINARY_FLOAT|BINARY_DOUBLE|REAL)\b/.test(column.nativeType.trim().toUpperCase())
  if (column.logicalType === 'bytes') return /^RAW\b/.test(column.nativeType.trim().toUpperCase())
  return false
}

function editHooksFor(placeholder: (position: number) => string): EditDialectHooks {
  return {
    quoteIdentifier, qualify, placeholder,
    literal: (cell, column) => literal(cell, column),
    comparable: oracleComparable,
    summarize: {
      insert: (target, columns) => `INSERT ${columns.length} value${columns.length === 1 ? '' : 's'} into ${target.qualified}`,
      update: (target, columns, key) => `UPDATE ${target.qualified} · ${columns.length} value${columns.length === 1 ? '' : 's'} · key ${key.join(', ')}`,
      delete: (target, key) => `DELETE FROM ${target.qualified} · key ${key.join(', ')}`,
    },
  }
}

/** Oracle's edit semantics with a caller-chosen bind spelling (OceanBase Connector/J needs positional `?`). */
export function createOracleEditFacet(placeholder: (position: number) => string = (position) => oracleDialect.placeholder(position)): EditFacet {
  const hooks = editHooksFor(placeholder)
  return {
    async build(request: EditBuildRequest): Promise<EditPlan> {
      return buildSimpleEdit(request, hooks)
    },
    async buildBatch(requests: readonly EditBuildRequest[]): Promise<EditPlan> {
      return buildBatchInsert(requests, hooks)
    },
  }
}

export const oracleEditFacet: EditFacet = createOracleEditFacet()
