/** PostgreSQL identifiers, placeholders, cursor-eligible reads and preview-only literal rendering. */
import type { CellValue, ColumnMetadata, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import { leadingKeyword as scanLeadingKeyword, quoteIdentifier as quoteWith, type DialectRuntime, type SqlTriviaSyntax } from '@dsh-data-center/driver-sdk/runtime'
import { tokenizeSql, type SqlToken } from '@dsh-data-center/driver-sdk/sql'
import { bytesFromBase64Cell } from '@dsh-data-center/driver-sdk/cells'
import { makeDriverError } from './errors.ts'
import { postgresProduct } from './manifest.ts'

export function quoteIdentifier(name: string): string {
  return quoteWith(name, '"')
}

export function qualifyObject(ref: ObjectRef): string {
  return [...ref.namespace, ref.name].map(quoteIdentifier).join('.')
}

export function placeholder(index: number): string {
  if (!Number.isInteger(index) || index < 1) throw new RangeError(`PostgreSQL placeholder index must be a positive integer: ${String(index)}`)
  return `$${index}`
}

/** The type name without modifiers, array brackets or a schema qualifier, lower-cased. */
function postgresNativeBase(nativeType: string): string {
  let name = nativeType.trim().toLowerCase().replace(/"/g, '')
  while (name.endsWith('[]')) name = name.slice(0, -2).trim()
  name = name.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()
  const dot = name.lastIndexOf('.')
  if (dot >= 0) name = name.slice(dot + 1).trim()
  return name
}

/**
 * Optimistic concurrency compares the old row with `column = $n`. PostgreSQL has no `=` for
 * `json` (only `jsonb`) or `xml`, so those columns stay out of the WHERE clause. `xml` is carried
 * as logicalType `text` by the catalog, hence the native-type check; binary and unclassified
 * columns never take part either.
 */
export function postgresComparable(column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): boolean {
  if (column.logicalType === 'bytes' || column.logicalType === 'unknown') return false
  const base = postgresNativeBase(column.nativeType)
  if (base === 'json' || base === 'xml' || base === '_json' || base === '_xml') return false
  if (column.logicalType === 'json') return base === 'jsonb' || base === '_jsonb'
  return true
}

/** Comment facts of the manifest, as the SDK's lexical scanners take them. */
export const POSTGRES_TRIVIA: SqlTriviaSyntax = Object.freeze({
  lineComments: postgresProduct.authoring.lineComments,
  blockComments: postgresProduct.authoring.blockComments,
  lineCommentRequiresWhitespace: postgresProduct.authoring.lineCommentRequiresWhitespace,
  executableComments: postgresProduct.authoring.executableComments,
})

/** First keyword after whitespace, comments and leading parentheses, upper-cased. */
export function firstKeyword(sql: string): string | undefined {
  return scanLeadingKeyword(sql, POSTGRES_TRIVIA, { skipParentheses: true })
}

/** What a cursor-eligible statement does: `read` only produces rows; `write` is DML … RETURNING. */
export type CursorPlan = 'read' | 'write'

/** The primary statement of a cursor-eligible text: its leading keyword (`SELECT`, `INSERT`, …) and what it does. */
export interface CursorStatement { readonly keyword: string; readonly plan: CursorPlan | undefined }

const PRIMARY_READS: ReadonlySet<string> = new Set(['SELECT', 'VALUES', 'TABLE'])
const PRIMARY_WRITES: ReadonlySet<string> = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE'])
/** A reserved primary keyword can never be an unquoted CTE name, so it ends the CTE list. */
const CTE_END_WORDS: ReadonlySet<string> = new Set([...PRIMARY_READS, ...PRIMARY_WRITES])

function primaryStatement(keyword: string, tokens: readonly SqlToken[]): CursorStatement {
  if (PRIMARY_READS.has(keyword)) return { keyword, plan: 'read' }
  if (!PRIMARY_WRITES.has(keyword)) return { keyword, plan: undefined }
  // DML without RETURNING yields no rows: the ordinary path is one round trip cheaper.
  const returning = tokens.some((token) => token.kind === 'word' && token.upper === 'RETURNING' && token.depth === 0)
  return { keyword, plan: returning ? 'write' : undefined }
}

/** The statement after a WITH clause: `WITH [RECURSIVE] name [(cols)] AS [NOT] MATERIALIZED ( … ) [, …] <primary>`. */
function statementAfterWith(tokens: readonly SqlToken[]): CursorStatement | undefined {
  const skipNested = (from: number): number => {
    let at = from
    while (at < tokens.length && tokens[at]!.depth > 0) at += 1
    return at
  }
  let i = 1
  if (tokens[i]?.kind === 'word' && tokens[i]!.upper === 'RECURSIVE') i += 1
  // Loop bound: a script never has hundreds of CTEs; an unreadable shape simply stays off the portal path.
  for (let guard = 0; guard < 256; guard += 1) {
    const name = tokens[i]
    if (name === undefined || name.kind !== 'word' || name.depth !== 0) return undefined
    if (CTE_END_WORDS.has(name.upper)) return primaryStatement(name.upper, tokens)
    i = skipNested(i + 1)
    if (tokens[i]?.kind !== 'word' || tokens[i]!.upper !== 'AS') return undefined
    i += 1
    while (tokens[i]?.kind === 'word' && (tokens[i]!.upper === 'NOT' || tokens[i]!.upper === 'MATERIALIZED')) i += 1
    i = skipNested(i)
  }
  return undefined
}

/**
 * The primary statement of a cursor-eligible text and whether it may run through a named portal:
 * `SELECT` / `VALUES` / `TABLE` / `WITH … SELECT` and `INSERT|UPDATE|DELETE|MERGE … RETURNING`
 * (also behind a WITH). The SQL is executed exactly as written (no wrapping), so bound parameters
 * are allowed. PostgreSQL runs a data-modifying `RETURNING` statement to completion before its
 * first row (portal strategy ONE_RETURNING), so paging through it never leaves the write half done.
 * Anything the lexer cannot read with certainty stays on the ordinary path.
 */
export function cursorStatement(sql: string): CursorStatement | undefined {
  let tokens: SqlToken[]
  try { tokens = tokenizeSql(postgresProduct.authoring, sql) } catch { return undefined }
  const first = tokens[0]
  if (first === undefined || first.kind !== 'word') return undefined
  // `(SELECT 1) UNION (SELECT 2)`: the first word sits inside the opening parenthesis.
  if (first.depth > 0) return first.upper === 'SELECT' ? { keyword: first.upper, plan: 'read' } : undefined
  if (first.upper === 'WITH') return statementAfterWith(tokens)
  return primaryStatement(first.upper, tokens)
}

/** What the statement does when it is cursor-eligible (`read` / `write`), undefined when it is not. */
export function cursorPlan(sql: string): CursorPlan | undefined {
  return cursorStatement(sql)?.plan
}

/** True for every statement `cursorPlan` would route through a server-side portal. */
export function isCursorRead(sql: string): boolean {
  return cursorPlan(sql) !== undefined
}

/**
 * Text literal as the session's `standard_conforming_strings` requires. When the setting is off
 * a plain `'…'` treats backslashes as escapes, so use the always-backslash-escaping `E'…'` form
 * and double the backslashes ourselves. The E form is valid in both modes.
 */
function quoteString(text: string, standardConformingStrings = true): string {
  if (standardConformingStrings) return `'${text.replaceAll("'", "''")}'`
  const escaped = text.replaceAll('\\', '\\\\').replaceAll("'", "''")
  return `E'${escaped}'`
}

function bytesHex(cell: Extract<CellValue, { kind: 'bytes' }>): string { return Buffer.from(bytesFromBase64Cell(cell)).toString('hex') }

/** Canonical array cells -> PostgreSQL array literal input text (`{...}`), escaping every element. */
export function pgArrayLiteralFromCells(values: readonly CellValue[]): string {
  const items = values.map((cell): string => {
    if (cell.kind === 'null') return 'NULL'
    if (cell.kind === 'array') return pgArrayLiteralFromCells(cell.value)
    let text: string
    switch (cell.kind) {
      case 'bool': text = cell.value ? 't' : 'f'; break
      case 'number': text = String(cell.value); break
      case 'float-special': text = cell.value; break
      case 'int64': case 'decimal': case 'text': case 'temporal': text = cell.value; break
      case 'json': text = cell.raw; break
      case 'bytes': text = `\\x${bytesHex(cell)}`; break
      case 'opaque': throw makeDriverError('unsupported', `Cannot bind an opaque value as a PostgreSQL array element (${cell.typeName}).`, { driverCode: 'DC_OPAQUE_PARAMETER', retryable: false })
    }
    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  })
  return `{${items.join(',')}}`
}

/**
 * Preview-only literal rendering. Execution always binds parameters; this exists so an edit
 * preview is complete SQL. Standard-conforming string literals ('' quoting, literal backslashes),
 * which matches the manifest's `stringEscape: 'standard'` and PG's modern default.
 */
export function literal(value: CellValue, column?: { readonly logicalType?: string }, standardConformingStrings = true): string | undefined {
  switch (value.kind) {
    case 'null': return 'NULL'
    case 'bool': return value.value ? 'TRUE' : 'FALSE'
    case 'number':
      if (!Number.isFinite(value.value)) return undefined
      return String(value.value)
    // PostgreSQL spells the IEEE specials as float8 text.
    case 'float-special': return `'${value.value}'::float8`
    case 'int64': case 'decimal': return value.value
    case 'text': return quoteString(value.value, standardConformingStrings)
    case 'bytes': return `decode('${bytesHex(value)}', 'hex')`
    case 'temporal': return quoteString(value.value, standardConformingStrings)
    case 'json': return quoteString(value.raw, standardConformingStrings)
    case 'array': {
      // A value the dialect cannot render (an array holding opaque elements) is left to the
      // exporter, which writes NULL and counts it — never an exception from the renderer.
      try { return quoteString(pgArrayLiteralFromCells(value.value), standardConformingStrings) } catch { return undefined }
    }
    case 'opaque': return undefined
  }
  void column
}

export const postgresDialect: DialectRuntime = {
  quoteIdentifier,
  qualify: qualifyObject,
  placeholder,
  literal,
}

/**
 * A session-bound dialect: only the literal form depends on session state. The flag is read lazily
 * so the session can refresh it when it observes a `SET/RESET standard_conforming_strings`.
 */
export function createPostgresDialect(standardConformingStrings: boolean | (() => boolean)): DialectRuntime {
  const standard = typeof standardConformingStrings === 'function' ? standardConformingStrings : () => standardConformingStrings
  return {
    quoteIdentifier,
    qualify: qualifyObject,
    placeholder,
    literal: (value, column) => literal(value, column, standard()),
  }
}
