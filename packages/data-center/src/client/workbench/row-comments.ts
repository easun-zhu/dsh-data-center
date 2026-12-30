/**
 * Resolves column remarks for the current-row viewer from the catalog. Query result metadata
 * carries types and (sometimes) source coordinates, but not database column remarks; the catalog
 * describe path is the one place that knows them. Tables come from the result's `source` fields
 * when present, otherwise from the executed statement's FROM / JOIN references.
 */
import type { ColumnMetadata, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { lexTokens, type Token } from './sql.ts'

export interface RowTableRef {
  readonly schema?: string
  readonly schemaQuoted?: boolean
  readonly name: string
  readonly nameQuoted?: boolean
}

export interface ParsedSqlTable extends RowTableRef {
  readonly alias?: string
  readonly aliasQuoted?: boolean
  /** A table-valued function call rather than a table name (`FROM generate_series(…)`). */
  readonly call?: boolean
}

export interface ProjectionHint {
  readonly qualifier?: string
  readonly column?: string
  readonly star?: boolean
}

export interface ProjectionHints {
  readonly items: readonly ProjectionHint[]
  readonly hasStar: boolean
}

interface NamePart {
  readonly value: string
  readonly quoted: boolean
}

const FROM_END_WORDS = new Set([
  'WHERE', 'GROUP', 'HAVING', 'ORDER', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'FETCH', 'LIMIT', 'OFFSET',
  'FOR', 'CONNECT', 'START', 'WINDOW', 'QUALIFY', 'RETURNING', 'SET', 'VALUES',
])
const ALIAS_STOP_WORDS = new Set([
  ...FROM_END_WORDS, 'ON', 'USING', 'AS', 'FROM', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER',
  'APPLY', 'SELECT', 'UPDATE', 'DELETE', 'INSERT', 'INTO', 'MERGE',
])

function decodeIdentifier(token: Token | undefined, profile: SqlAuthoringProfile): NamePart | undefined {
  if (token === undefined) return undefined
  if (token.kind === 'word') return { value: token.text, quoted: false }
  if (token.kind !== 'identifier') return undefined
  const opening = profile.identifierQuote
  const closing = opening === '[' ? ']' : opening
  if (token.text.length < opening.length + closing.length || !token.text.startsWith(opening) || !token.text.endsWith(closing)) {
    return { value: token.text, quoted: true }
  }
  return {
    value: token.text.slice(opening.length, token.text.length - closing.length).replaceAll(closing + closing, closing),
    quoted: true,
  }
}

function significant(sql: string, profile: SqlAuthoringProfile): readonly Token[] {
  return lexTokens(sql, profile).filter((token) => token.kind !== 'ws' && token.kind !== 'comment' && token.kind !== 'string')
}

function isAliasStop(token: Token | undefined): boolean {
  if (token === undefined) return true
  if (token.kind === 'identifier') return false
  if (token.kind !== 'word') return true
  return ALIAS_STOP_WORDS.has(token.upper)
}

function parseTableAt(tokens: readonly Token[], start: number, profile: SqlAuthoringProfile): { readonly ref?: RowTableRef; readonly alias?: NamePart; readonly call?: boolean; readonly next: number } {
  let index = start
  while (tokens[index]?.kind === 'word' && (tokens[index]!.upper === 'ONLY' || tokens[index]!.upper === 'LATERAL')) index += 1
  if (tokens[index]?.kind === 'symbol' && tokens[index]!.text === '(') return { next: index }
  const first = decodeIdentifier(tokens[index], profile)
  if (first === undefined) return { next: index }
  const parts: NamePart[] = [first]
  index += 1
  while (tokens[index]?.kind === 'symbol' && tokens[index]!.text === '.') {
    const nextPart = decodeIdentifier(tokens[index + 1], profile)
    if (nextPart === undefined) break
    parts.push(nextPart)
    index += 2
  }
  const name = parts[parts.length - 1]!
  const schema = parts.length >= 2 ? parts[parts.length - 2] : undefined
  const ref: RowTableRef = {
    name: name.value, nameQuoted: name.quoted,
    ...(schema === undefined ? {} : { schema: schema.value, schemaQuoted: schema.quoted }),
  }
  if (tokens[index]?.kind === 'symbol' && tokens[index]!.text === '(') return { ref, call: true, next: index }
  if (tokens[index]?.kind === 'word' && tokens[index]!.upper === 'AS') index += 1
  const alias = decodeIdentifier(tokens[index], profile)
  if (alias === undefined || isAliasStop(tokens[index])) return { ref, next: index }
  return { ref, alias, next: index + 1 }
}

/**
 * Base tables referenced by the statement's FROM / JOIN clauses (including comma joins and
 * subqueries). Expression-level FROM (EXTRACT / TRIM) is ignored because its parenthesis frame
 * has no SELECT.
 */
export function parseSqlTables(sql: string, profile: SqlAuthoringProfile): readonly ParsedSqlTable[] {
  const tokens = significant(sql, profile)
  const frames: { hasSelect: boolean; eligible: boolean }[] = [{ hasSelect: false, eligible: true }]
  const derivedParens = new Set<number>()
  const out: ParsedSqlTable[] = []
  let inFrom = false
  let fromDepth = 0
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === '(') {
      const parent = frames[frames.length - 1]!
      frames.push({ hasSelect: false, eligible: parent.eligible && derivedParens.has(index) })
      index += 1
      continue
    }
    if (token.kind === 'symbol' && token.text === ')') {
      if (frames.length > 1) frames.pop()
      if (inFrom && frames.length - 1 < fromDepth) inFrom = false
      index += 1
      continue
    }
    const depth = frames.length - 1
    const upper = token.kind === 'word' ? token.upper : ''
    if (depth === 0 && (upper === 'UNION' || upper === 'INTERSECT' || upper === 'EXCEPT' || upper === 'MINUS')) break
    if (upper === 'SELECT') frames[depth]!.hasSelect = true
    if (!frames[depth]!.eligible) { index += 1; continue }
    if (upper === 'FROM' || upper === 'JOIN') {
      if (upper === 'FROM') { inFrom = true; fromDepth = depth }
      if (tokens[index + 1]?.kind === 'symbol' && tokens[index + 1]!.text === '(') derivedParens.add(index + 1)
      const parsed = parseTableAt(tokens, index + 1, profile)
      if (parsed.ref !== undefined) {
        out.push({
          ...parsed.ref,
          ...(parsed.alias === undefined ? {} : { alias: parsed.alias.value, aliasQuoted: parsed.alias.quoted }),
          ...(parsed.call === true ? { call: true } : {}),
        })
      }
      index = Math.max(index + 1, parsed.next)
      continue
    }
    if (inFrom && depth === fromDepth && token.kind === 'symbol' && token.text === ',') {
      if (tokens[index + 1]?.kind === 'symbol' && tokens[index + 1]!.text === '(') derivedParens.add(index + 1)
      const parsed = parseTableAt(tokens, index + 1, profile)
      if (parsed.ref !== undefined) {
        out.push({
          ...parsed.ref,
          ...(parsed.alias === undefined ? {} : { alias: parsed.alias.value, aliasQuoted: parsed.alias.quoted }),
          ...(parsed.call === true ? { call: true } : {}),
        })
      }
      index = Math.max(index + 1, parsed.next)
      continue
    }
    if (inFrom && depth === fromDepth && FROM_END_WORDS.has(upper)) inFrom = false
    index += 1
  }
  return dedupeTables(out)
}

function tableKey(ref: RowTableRef): string {
  return `${(ref.schema ?? '').toLowerCase()}\u0000${ref.name.toLowerCase()}`
}

function dedupeTables(tables: readonly ParsedSqlTable[]): readonly ParsedSqlTable[] {
  const seen = new Set<string>()
  const out: ParsedSqlTable[] = []
  for (const table of tables) {
    const key = `${tableKey(table)}\u0000${(table.alias ?? '').toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(table)
  }
  return out
}

function splitSelectList(tokens: readonly Token[], from: number, to: number): readonly (readonly Token[])[] {
  const items: Token[][] = []
  let current: Token[] = []
  let depth = 0
  for (let index = from; index < to; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === '(') depth += 1
    if (token.kind === 'symbol' && token.text === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && token.kind === 'symbol' && token.text === ',') {
      items.push(current)
      current = []
      continue
    }
    current.push(token)
  }
  if (current.length > 0) items.push(current)
  return items
}

function parseProjectionItem(raw: readonly Token[], first: boolean, profile: SqlAuthoringProfile): ProjectionHint {
  let tokens = [...raw]
  if (first) {
    while (tokens[0]?.kind === 'word' && (tokens[0]!.upper === 'DISTINCT' || tokens[0]!.upper === 'ALL')) tokens.shift()
  }
  if (tokens.length === 0) return {}
  const asIndex = tokens.findIndex((token) => token.kind === 'word' && token.upper === 'AS')
  if (asIndex > 0) tokens = tokens.slice(0, asIndex)
  else if (tokens.length >= 2) {
    const last = tokens[tokens.length - 1]!
    const previous = tokens[tokens.length - 2]!
    // A trailing bare word after an expression / qualified name is an implicit alias.
    if ((last.kind === 'word' || last.kind === 'identifier') && !(previous.kind === 'symbol' && previous.text === '.')) tokens.pop()
  }
  if (tokens.length === 1 && tokens[0]!.kind === 'symbol' && tokens[0]!.text === '*') return { star: true }
  if (tokens.length === 3 && tokens[1]!.kind === 'symbol' && tokens[1]!.text === '.' && tokens[2]!.kind === 'symbol' && tokens[2]!.text === '*') {
    const qualifier = decodeIdentifier(tokens[0], profile)
    return qualifier === undefined ? { star: true } : { star: true, qualifier: qualifier.value }
  }
  const parts: NamePart[] = []
  let index = 0
  while (index < tokens.length) {
    const part = decodeIdentifier(tokens[index], profile)
    if (part === undefined) return {}
    parts.push(part)
    index += 1
    if (index === tokens.length) break
    if (tokens[index]?.kind !== 'symbol' || tokens[index]!.text !== '.') return {}
    index += 1
  }
  if (parts.length === 1) return { column: parts[0]!.value }
  return { qualifier: parts[parts.length - 2]!.value, column: parts[parts.length - 1]!.value }
}

/** Result-column qualifiers / names when the SELECT list is a plain comma-separated list. */
export function parseProjectionHints(sql: string, profile: SqlAuthoringProfile): ProjectionHints {
  const tokens = significant(sql, profile)
  let depth = 0
  let selectAt = -1
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === '(') depth += 1
    else if (token.kind === 'symbol' && token.text === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && token.kind === 'word' && token.upper === 'SELECT') { selectAt = index; break }
  }
  if (selectAt < 0) return { items: [], hasStar: false }
  let end = tokens.length
  depth = 0
  for (let index = selectAt + 1; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === '(') depth += 1
    else if (token.kind === 'symbol' && token.text === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && token.kind === 'word' && (token.upper === 'FROM' || FROM_END_WORDS.has(token.upper))) { end = index; break }
  }
  const items = splitSelectList(tokens, selectAt + 1, end).map((item, index) => parseProjectionItem(item, index === 0, profile))
  return { items, hasStar: items.some((item) => item.star === true) }
}

interface LoadedTable {
  readonly ref: RowTableRef
  readonly alias?: NamePart
  readonly columns: readonly ColumnMetadata[]
}

function nameMatches(candidate: string | undefined, declared: string): boolean {
  if (candidate === undefined || candidate === '') return false
  return candidate === declared || candidate.toLowerCase() === declared.toLowerCase()
}

function findColumn(columns: readonly ColumnMetadata[], candidates: readonly (string | undefined)[]): ColumnMetadata | undefined {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === '') continue
    const exact = columns.find((column) => column.name === candidate)
    if (exact !== undefined) return exact
  }
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === '') continue
    const lower = candidate.toLowerCase()
    const loose = columns.find((column) => column.name.toLowerCase() === lower)
    if (loose !== undefined) return loose
  }
  return undefined
}

function commentOf(column: ColumnMetadata | undefined): string | undefined {
  const comment = column?.comment?.trim()
  return comment === undefined || comment === '' ? undefined : comment
}

function agreedComment(columns: readonly (ColumnMetadata | undefined)[]): string | undefined {
  if (columns.length === 0) return undefined
  const first = commentOf(columns[0])
  if (first === undefined) return undefined
  return columns.every((column) => commentOf(column) === first) ? first : undefined
}

function sourceTableKey(source: NonNullable<ColumnMetadata['source']>): string {
  return `${(source.namespace ?? '').toLowerCase()}\u0000${(source.table ?? '').toLowerCase()}`
}

/**
 * Loads distinct source tables once (caller supplies catalog-backed `loadTable`) and maps result
 * column ordinals to catalog comments. Any ambiguity leaves that column blank rather than guessing.
 */
export async function resolveRowComments(options: {
  readonly columns: readonly ColumnMetadata[]
  readonly statementSql?: string
  readonly profile?: SqlAuthoringProfile
  readonly loadTable: (ref: RowTableRef) => Promise<readonly ColumnMetadata[] | undefined>
}): Promise<Readonly<Record<number, string>>> {
  const { columns, statementSql, profile, loadTable } = options
  if (columns.every((column) => commentOf(column) !== undefined)) return {}
  const parsed = statementSql !== undefined && profile !== undefined ? parseSqlTables(statementSql, profile) : []
  const occurrences: { readonly ref: RowTableRef; readonly alias?: NamePart }[] = parsed.map((table) => ({
    ref: { name: table.name, nameQuoted: table.nameQuoted === true, ...(table.schema === undefined ? {} : { schema: table.schema, schemaQuoted: table.schemaQuoted === true }) },
    ...(table.alias === undefined ? {} : { alias: { value: table.alias, quoted: table.aliasQuoted === true } }),
  }))
  for (const column of columns) {
    const source = column.source
    if (source?.table === undefined || source.table === '') continue
    const ref: RowTableRef = {
      name: source.table, nameQuoted: true,
      ...(source.namespace === undefined || source.namespace === '' ? {} : { schema: source.namespace, schemaQuoted: true }),
    }
    if (!occurrences.some((occurrence) => tableKey(occurrence.ref) === tableKey(ref))) occurrences.push({ ref })
  }
  if (occurrences.length === 0) return {}

  const unique = new Map<string, RowTableRef>()
  for (const occurrence of occurrences) {
    if (!unique.has(tableKey(occurrence.ref))) unique.set(tableKey(occurrence.ref), occurrence.ref)
  }
  const loaded = new Map<string, readonly ColumnMetadata[]>()
  await Promise.all([...unique].map(async ([key, ref]) => {
    try {
      const description: readonly ColumnMetadata[] | undefined = await loadTable(ref)
      if (description !== undefined) loaded.set(key, description)
    } catch { /* best effort: a missing table or catalog failure leaves descriptions blank */ }
  }))
  const tables: LoadedTable[] = occurrences.flatMap((occurrence) => {
    const found = loaded.get(tableKey(occurrence.ref))
    return found === undefined ? [] : [{ ref: occurrence.ref, ...(occurrence.alias === undefined ? {} : { alias: occurrence.alias }), columns: found }]
  })
  if (tables.length === 0) return {}

  const hints = statementSql !== undefined && profile !== undefined ? parseProjectionHints(statementSql, profile) : { items: [], hasStar: false }
  interface ExpandedHint {
    readonly table?: LoadedTable
    readonly qualifier?: string
    readonly column?: string
  }
  const expanded: ExpandedHint[] = []
  let expandable = hints.items.length > 0
  for (const item of hints.items) {
    if (item.star === true) {
      const scoped = item.qualifier === undefined
        ? tables
        : tables.filter((table) => nameMatches(item.qualifier, table.alias?.value ?? table.ref.name) || nameMatches(item.qualifier, table.ref.name))
      if (scoped.length === 0) { expandable = false; break }
      for (const table of scoped) {
        for (const column of table.columns) {
          if (column.generated && column.name.toUpperCase() === 'ROWID' && column.nativeType.toUpperCase() === 'ROWID') continue
          expanded.push({ table, column: column.name })
        }
      }
    } else {
      expanded.push({
        ...(item.qualifier === undefined ? {} : { qualifier: item.qualifier }),
        ...(item.column === undefined ? {} : { column: item.column }),
      })
    }
  }
  const ordinalHints = expandable && expanded.length === columns.length ? expanded : []
  const resolved: Record<number, string> = {}

  columns.forEach((column, index) => {
    if (commentOf(column) !== undefined) return
    const candidates = [column.source?.column, column.name, column.label]
    const source = column.source
    if (source?.table !== undefined && source.table !== '') {
      const sourceKey = sourceTableKey(source)
      const hit = tables.find((table) => tableKey(table.ref) === sourceKey)
      if (hit !== undefined) {
        const comment = commentOf(findColumn(hit.columns, [source.column, column.name, column.label]))
        if (comment !== undefined) { resolved[index] = comment; return }
      }
    }
    const hint = ordinalHints[index]
    if (hint?.table !== undefined) {
      const comment = commentOf(findColumn(hint.table.columns, [hint.column, column.source?.column, column.name, column.label]))
      if (comment !== undefined) { resolved[index] = comment; return }
    }
    if (hint?.column !== undefined) {
      const qualifier = hint.qualifier
      const scoped = qualifier === undefined
        ? tables
        : tables.filter((table) => nameMatches(qualifier, table.alias?.value ?? table.ref.name) || nameMatches(qualifier, table.ref.name))
      const matches = scoped.flatMap((table) => {
        const found = findColumn(table.columns, [hint.column, ...candidates])
        return found === undefined ? [] : [found]
      })
      const comment = scoped.length === 1 ? commentOf(matches[0]) : agreedComment(matches)
      if (comment !== undefined) { resolved[index] = comment; return }
    }
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === '') continue
      const matches = tables.flatMap((table) => {
        const found = findColumn(table.columns, [candidate])
        return found === undefined ? [] : [found]
      })
      const distinctColumns = new Set(matches.map((match) => `${match.name.toLowerCase()}`))
      if (distinctColumns.size !== 1) continue
      const comment = agreedComment(matches)
      if (comment !== undefined) { resolved[index] = comment; return }
    }
  })
  return resolved
}
