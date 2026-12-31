/**
 * Conservative parser for the result-set editing slice. It accepts only one plain SELECT over one
 * table whose output columns are direct physical columns (or `*`). Joins, expressions, grouping,
 * set operations, subqueries and locking reads deliberately return undefined: an incorrect table
 * or column mapping must never reach a write path.
 */
import type { ColumnMetadata, ObjectRef, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { scanLexicalRun } from '@dsh-data-center/driver-sdk/sql'

type TokenKind = 'word' | 'identifier' | 'string' | 'symbol'
interface Token { readonly kind: TokenKind; readonly text: string; readonly upper: string; readonly start: number }

function skipComment(profile: SqlAuthoringProfile, sql: string, index: number): number {
  const line = profile.lineComments.find((marker) => sql.startsWith(marker, index))
  if (line !== undefined) {
    const requiresSpace = profile.lineCommentWhitespaceMarkers !== undefined
      ? profile.lineCommentWhitespaceMarkers.includes(line)
      : profile.lineCommentRequiresWhitespace === true
    const after = sql[index + line.length]
    if (requiresSpace && after !== undefined && !/[\s\u0000-\u001f]/.test(after)) return -1
    const end = sql.indexOf('\n', index + line.length)
    return end < 0 ? sql.length : end + 1
  }
  const block = profile.blockComments.find((marker) => sql.startsWith(marker.start, index))
  if (block === undefined) return -1
  let cursor = index + block.start.length
  if (block.nested !== true) {
    const end = sql.indexOf(block.end, cursor)
    return end < 0 ? sql.length : end + block.end.length
  }
  let depth = 1
  while (cursor < sql.length && depth > 0) {
    if (sql.startsWith(block.start, cursor)) { depth += 1; cursor += block.start.length }
    else if (sql.startsWith(block.end, cursor)) { depth -= 1; cursor += block.end.length }
    else cursor += 1
  }
  return cursor
}

function lex(sql: string, profile: SqlAuthoringProfile): Token[] | undefined {
  if (profile.executableComments.some((marker) => marker !== '' && sql.includes(marker))) return undefined
  const out: Token[] = []
  let index = 0
  while (index < sql.length) {
    const ch = sql[index]!
    if (/\s/.test(ch)) { index += 1; continue }
    const commentEnd = skipComment(profile, sql, index)
    if (commentEnd >= 0) { index = Math.max(index + 1, commentEnd); continue }
    const lexical = scanLexicalRun(profile, sql, index)
    if (lexical !== undefined) {
      const text = sql.slice(index, lexical.end)
      const kind: TokenKind = sql.startsWith(profile.identifierQuote, index) ? 'identifier' : 'string'
      out.push({ kind, text, upper: text.toUpperCase(), start: index })
      index = Math.max(index + 1, lexical.end)
      continue
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      const start = index
      index += 1
      while (index < sql.length && /[A-Za-z0-9_$#\u0080-\uffff]/.test(sql[index]!)) index += 1
      const text = sql.slice(start, index)
      out.push({ kind: 'word', text, upper: text.toUpperCase(), start })
      continue
    }
    out.push({ kind: 'symbol', text: ch, upper: ch, start: index })
    index += 1
  }
  return out
}

function identifierValue(token: Token | undefined, profile: SqlAuthoringProfile): string | undefined {
  if (token?.kind === 'word') return token.text
  if (token?.kind !== 'identifier') return undefined
  const opening = profile.identifierQuote
  const closing = opening === '[' ? ']' : opening
  if (!token.text.startsWith(opening) || !token.text.endsWith(closing)) return undefined
  return token.text.slice(opening.length, token.text.length - closing.length).replaceAll(closing + closing, closing)
}

interface Projection {
  readonly star?: true
  readonly qualifier?: string
  readonly column?: string
  readonly alias?: string
}

interface ParsedSingleSelect {
  readonly schema?: string
  readonly table: string
  readonly projections: readonly Projection[]
}

const CLAUSE_WORDS = new Set(['WHERE', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH'])
const ALIAS_STOP = new Set([
  ...CLAUSE_WORDS, 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER', 'APPLY',
  'ON', 'USING', 'AS', 'FROM', 'GROUP', 'HAVING', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'WINDOW', 'QUALIFY', 'RETURNING', 'FOR',
])
const UNSUPPORTED_TOP_LEVEL = new Set([
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER', 'APPLY', 'GROUP', 'HAVING',
  'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'WINDOW', 'QUALIFY', 'RETURNING', 'FOR', 'INTO',
])

function projectionOf(tokens: readonly Token[], profile: SqlAuthoringProfile): Projection | undefined {
  if (tokens.length === 1 && tokens[0]!.kind === 'symbol' && tokens[0]!.text === '*') return { star: true }
  if (tokens.length === 3 && tokens[1]!.kind === 'symbol' && tokens[1]!.text === '.'
    && tokens[2]!.kind === 'symbol' && tokens[2]!.text === '*') {
    const qualifier = identifierValue(tokens[0], profile)
    return qualifier === undefined ? undefined : { star: true, qualifier }
  }
  let end = tokens.length
  let alias: string | undefined
  if (tokens.length >= 3 && tokens[tokens.length - 2]!.kind === 'word' && tokens[tokens.length - 2]!.upper === 'AS') {
    alias = identifierValue(tokens[tokens.length - 1], profile)
    if (alias === undefined) return undefined
    end -= 2
  }
  const head = tokens.slice(0, end)
  if (head.length === 1) {
    const column = identifierValue(head[0], profile)
    return column === undefined ? undefined : { column, ...(alias === undefined ? {} : { alias }) }
  }
  if (head.length === 3 && head[1]!.kind === 'symbol' && head[1]!.text === '.') {
    const qualifier = identifierValue(head[0], profile)
    const column = identifierValue(head[2], profile)
    if (qualifier === undefined || column === undefined) return undefined
    return { qualifier, column, ...(alias === undefined ? {} : { alias }) }
  }
  return undefined
}

/** Parses only `SELECT direct_columns|* FROM [schema.]table [alias] [WHERE …] [ORDER BY …] [LIMIT …]`. */
export function parseResultEditSelect(sql: string, profile: SqlAuthoringProfile): ParsedSingleSelect | undefined {
  const tokens = lex(sql, profile)
  if (tokens === undefined || tokens.length === 0) return undefined
  if (tokens[tokens.length - 1]?.kind === 'symbol' && tokens[tokens.length - 1]!.text === ';') tokens.pop()
  if (tokens.length === 0 || tokens.some((token) => token.kind === 'symbol' && token.text === ';')) return undefined
  if (tokens[0]!.kind !== 'word' || tokens[0]!.upper !== 'SELECT') return undefined
  // A nested SELECT anywhere (CTE bodies, scalar subqueries, derived tables) cannot map one output
  // row to one writable row. `SELECT` quoted as an identifier is tokenised separately and allowed.
  if (tokens.some((token, index) => index > 0 && token.kind === 'word' && token.upper === 'SELECT')) return undefined

  let depth = 0
  let fromAt = -1
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === '(') depth += 1
    else if (token.kind === 'symbol' && token.text === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && token.kind === 'word' && token.upper === 'FROM') { fromAt = index; break }
  }
  if (fromAt <= 1) return undefined

  depth = 0
  const projections: Projection[] = []
  let itemStart = 1
  const pushProjection = (end: number): boolean => {
    const projection = projectionOf(tokens.slice(itemStart, end), profile)
    if (projection === undefined) return false
    projections.push(projection)
    return true
  }
  for (let index = 1; index < fromAt; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === '(') depth += 1
    else if (token.kind === 'symbol' && token.text === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && token.kind === 'symbol' && token.text === ',') {
      if (!pushProjection(index)) return undefined
      itemStart = index + 1
    }
  }
  if (!pushProjection(fromAt)) return undefined
  if (projections.some((projection) => projection.star === true)) {
    if (projections.length !== 1) return undefined
  }

  let index = fromAt + 1
  const parts: string[] = []
  const first = identifierValue(tokens[index], profile)
  if (first === undefined) return undefined
  parts.push(first)
  index += 1
  while (tokens[index]?.kind === 'symbol' && tokens[index]!.text === '.') {
    const part = identifierValue(tokens[index + 1], profile)
    if (part === undefined) return undefined
    parts.push(part)
    index += 2
  }
  if (parts.length > 2) return undefined
  if (tokens[index]?.kind === 'symbol' && tokens[index]!.text === '(') return undefined

  let alias: string | undefined
  if (tokens[index]?.kind === 'word' && tokens[index]!.upper === 'AS') {
    alias = identifierValue(tokens[index + 1], profile)
    if (alias === undefined) return undefined
    index += 2
  } else if (tokens[index] !== undefined && !(tokens[index]!.kind === 'word' && ALIAS_STOP.has(tokens[index]!.upper))) {
    alias = identifierValue(tokens[index], profile)
    if (alias === undefined) return undefined
    index += 1
  }

  const qualifier = alias ?? parts[parts.length - 1]!
  for (const projection of projections) {
    if (projection.qualifier !== undefined && projection.qualifier.toLowerCase() !== qualifier.toLowerCase()) return undefined
  }

  depth = 0
  let clause: 'where' | 'order' | 'tail' | undefined
  for (; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === '(') { depth += 1; continue }
    if (token.kind === 'symbol' && token.text === ')') { depth = Math.max(0, depth - 1); continue }
    if (depth > 0 || token.kind !== 'word') {
      if (depth === 0 && token.kind === 'symbol' && token.text === ',' && clause === undefined) return undefined
      continue
    }
    if (UNSUPPORTED_TOP_LEVEL.has(token.upper) || token.upper === 'FROM') return undefined
    if (token.upper === 'WHERE') { clause = 'where'; continue }
    if (token.upper === 'ORDER') { clause = 'order'; continue }
    if (token.upper === 'LIMIT' || token.upper === 'OFFSET' || token.upper === 'FETCH') { clause = 'tail'; continue }
  }

  return {
    ...(parts.length === 2 ? { schema: parts[0]! } : {}),
    table: parts[parts.length - 1]!,
    projections,
  }
}

export interface ResolvedProjectionColumn {
  readonly resultIndex: number
  readonly resultName: string
  readonly columnName: string
}

/**
 * Proves every output column maps to one real table column. `*` is accepted only when every returned
 * column name uniquely matches the described table. Duplicate physical mappings are refused.
 */
export function mapResultProjection(
  parsed: ParsedSingleSelect,
  described: readonly ColumnMetadata[],
  resultColumns: readonly string[],
): readonly ResolvedProjectionColumn[] | undefined {
  if (resultColumns.length === 0) return undefined
  const findColumn = (wanted: string): ColumnMetadata | undefined => {
    const exact = described.filter((column) => column.name === wanted)
    if (exact.length === 1) return exact[0]
    const folded = described.filter((column) => column.name.toLowerCase() === wanted.toLowerCase())
    return folded.length === 1 ? folded[0] : undefined
  }
  const resolve = (resultIndex: number, tableColumn: ColumnMetadata): ResolvedProjectionColumn | undefined =>
    tableColumn === undefined ? undefined : { resultIndex, resultName: resultColumns[resultIndex]!, columnName: tableColumn.name }

  const mapped: ResolvedProjectionColumn[] = []
  if (parsed.projections[0]?.star === true) {
    for (let index = 0; index < resultColumns.length; index += 1) {
      const column = findColumn(resultColumns[index]!)
      const binding = column === undefined ? undefined : resolve(index, column)
      if (binding === undefined) return undefined
      mapped.push(binding)
    }
  } else {
    if (parsed.projections.length !== resultColumns.length) return undefined
    for (let index = 0; index < parsed.projections.length; index += 1) {
      const projection = parsed.projections[index]!
      if (projection.column === undefined) return undefined
      const column = findColumn(projection.column)
      if (column === undefined) return undefined
      const expectedName = projection.alias ?? column.name
      if (resultColumns[index]!.toLowerCase() !== expectedName.toLowerCase()) return undefined
      const binding = resolve(index, column)
      if (binding === undefined) return undefined
      mapped.push(binding)
    }
  }
  const resultNames = resultColumns.map((name) => name.toLowerCase())
  if (new Set(resultNames).size !== resultNames.length) return undefined
  const physical = mapped.map((entry) => entry.columnName.toLowerCase())
  if (new Set(physical).size !== physical.length) return undefined
  return mapped
}

export function resultEditRef(parsed: ParsedSingleSelect, defaultNamespace: readonly string[]): ObjectRef {
  return { namespace: parsed.schema === undefined ? [...defaultNamespace] : [parsed.schema], name: parsed.table }
}
