/** Completion rules that keep ordinary identifiers unquoted while preserving dialect-safe quoting. */
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import type { SQLDialect, SQLNamespace } from '@codemirror/lang-sql'
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { identifierFoldingFor, type IdentifierFolding } from './editor-dialects.ts'
import { formatKnownIdentifier } from '../../shared/sql-identifiers.ts'
import { lexTokens, statementAtCaret, statementRanges, type Token } from './sql.ts'

const IDENTIFIER_PREFIX = /^[\w$#]*$/

/** True when inserting this catalog name without quotes would change or invalidate its meaning. */
export function identifierNeedsQuotes(label: string, profile: SqlAuthoringProfile | undefined, dialect: SQLDialect): boolean {
  const style = profile ?? { identifierQuote: dialect.spec.identifierQuotes?.[0] === '`' ? '`' as const : dialect.spec.identifierQuotes?.[0] === '[' ? '[' as const : '"' as const, keywords: [] }
  return formatKnownIdentifier(label, style, identifierFoldingFor(profile, dialect)) !== label
}

/** Quote and escape one identifier with the first identifier quote of the active SQL dialect. */
export function quotedIdentifier(label: string, dialect: SQLDialect): string {
  const opening = dialect.spec.identifierQuotes?.[0] ?? '"'
  const closing = opening === '[' ? ']' : opening
  return `${opening}${label.replaceAll(closing, closing + closing)}${closing}`
}

/**
 * CodeMirror filters on `label`, while `displayLabel` is only for rendering and `apply` is what gets
 * inserted. Column filter keys use ASCII lower case so typed lower-case prefixes keep matching
 * names stored upper-case (Oracle and many JDBC catalogs), without changing the visible or inserted
 * name. Object names keep their raw key because the SQL language's schema tree indexes that key.
 */
export function identifierCompletion(
  label: string,
  type: 'type' | 'property',
  profile: SqlAuthoringProfile | undefined,
  dialect: SQLDialect,
): Completion {
  const matchLabel = type === 'property'
    ? label.replace(/[A-Z]/g, (character) => character.toLowerCase())
    : label
  const needsQuotes = identifierNeedsQuotes(label, profile, dialect)
  return {
    label: matchLabel,
    ...(matchLabel === label ? {} : { displayLabel: label }),
    ...(needsQuotes
      ? { apply: quotedIdentifier(label, dialect) }
      : matchLabel === label ? {} : { apply: label }),
    type,
  }
}

function isSelfNamespace(schema: SQLNamespace): schema is { self: Completion; children: SQLNamespace } {
  if (Array.isArray(schema) || !('self' in schema) || !('children' in schema)) return false
  const self = (schema as { readonly self?: unknown }).self
  return self !== null && typeof self === 'object' && typeof (self as { readonly label?: unknown }).label === 'string'
}

/** Rewrites the catalog namespace so CodeMirror receives our explicit apply choice for every generated name. */
export function completionNamespace(
  schema: SQLNamespace,
  profile: SqlAuthoringProfile | undefined,
  dialect: SQLDialect,
): SQLNamespace {
  if (Array.isArray(schema)) {
    return schema.map((item) => typeof item === 'string' ? identifierCompletion(item, 'property', profile, dialect) : item)
  }
  if (isSelfNamespace(schema)) {
    return { self: schema.self, children: completionNamespace(schema.children, profile, dialect) }
  }
  const out: Record<string, SQLNamespace> = {}
  for (const [name, children] of Object.entries(schema)) {
    out[name] = {
      self: identifierCompletion(name, 'type', profile, dialect),
      children: completionNamespace(children, profile, dialect),
    }
  }
  return out
}

export interface SqlTableReference {
  readonly schema?: string
  readonly name: string
  readonly schemaQuoted?: boolean
  readonly nameQuoted?: boolean
}

export type SqlColumnLoader = (ref: SqlTableReference) => Promise<readonly string[]>

export interface SqlCompletionConfig {
  readonly profile: SqlAuthoringProfile | undefined
  readonly dialect: SQLDialect
  readonly tables?: Readonly<Record<string, readonly string[]>>
  readonly defaultSchema?: string
  readonly loadColumns?: SqlColumnLoader
}

interface NamePart {
  readonly value: string
  readonly quoted: boolean
}

interface StatementAlias {
  readonly alias: NamePart
  readonly ref: SqlTableReference
}

interface QualifierContext {
  readonly chain: readonly NamePart[]
  readonly from: number
}

const FROM_END_WORDS = new Set([
  'WHERE', 'GROUP', 'HAVING', 'ORDER', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'FETCH', 'LIMIT', 'OFFSET',
  'FOR', 'CONNECT', 'START', 'WINDOW', 'QUALIFY', 'RETURNING', 'SET', 'VALUES',
])

const ALIAS_STOP_WORDS = new Set([
  ...FROM_END_WORDS, 'ON', 'USING', 'AS', 'FROM', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER',
  'APPLY', 'SELECT', 'UPDATE', 'DELETE', 'INSERT', 'INTO', 'MERGE',
])

function decodeIdentifierToken(token: Token | undefined, profile: SqlAuthoringProfile): NamePart | undefined {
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

function foldedIdentifier(value: string, folding: IdentifierFolding): string {
  if (folding === 'upper') return value.toUpperCase()
  if (folding === 'lower') return value.toLowerCase()
  return value
}

/** Compare an identifier typed in SQL with an alias/name declared earlier in the same statement. */
function identifierEquals(input: NamePart, declared: NamePart, folding: IdentifierFolding): boolean {
  if (input.quoted) return input.value === declared.value
  if (declared.quoted) {
    if (folding === 'case-insensitive') return input.value.toLowerCase() === declared.value.toLowerCase()
    return declared.value === foldedIdentifier(declared.value, folding) && input.value.toLowerCase() === declared.value.toLowerCase()
  }
  return input.value.toLowerCase() === declared.value.toLowerCase()
}

/** Compare an identifier typed in SQL with a catalog/namespace name returned by the server. */
function catalogNameEquals(part: NamePart, actual: string): boolean {
  return part.quoted ? part.value === actual : part.value.toLowerCase() === actual.toLowerCase()
}

function findTableKey(tables: Readonly<Record<string, readonly string[]>>, part: NamePart, folding: IdentifierFolding): string | undefined {
  const keys = Object.keys(tables)
  if (part.quoted) return keys.find((key) => key === part.value)
  const folded = foldedIdentifier(part.value, folding)
  return keys.find((key) => key === folded) ?? keys.find((key) => key.toLowerCase() === part.value.toLowerCase())
}

function isAliasStop(token: Token): boolean {
  if (token.kind === 'identifier') return false
  if (token.kind !== 'word') return true
  return ALIAS_STOP_WORDS.has(token.upper)
}

function skipParentheses(tokens: readonly Token[], start: number): number {
  let depth = 0
  let index = start
  while (index < tokens.length) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === '(') depth += 1
    if (token.kind === 'symbol' && token.text === ')') {
      depth -= 1
      if (depth === 0) return index + 1
    }
    index += 1
  }
  return index
}

function parseTableReference(tokens: readonly Token[], start: number, profile: SqlAuthoringProfile): { readonly alias?: StatementAlias; readonly next: number } {
  let index = start
  while (tokens[index]?.kind === 'word' && (tokens[index]!.upper === 'ONLY' || tokens[index]!.upper === 'LATERAL')) index += 1
  if (tokens[index]?.kind === 'symbol' && tokens[index]!.text === '(') {
    index = skipParentheses(tokens, index)
    if (tokens[index]?.kind === 'word' && tokens[index]!.upper === 'AS') index += 1
    if (tokens[index] !== undefined && !isAliasStop(tokens[index]!) && decodeIdentifierToken(tokens[index], profile) !== undefined) index += 1
    return { next: index }
  }
  const first = decodeIdentifierToken(tokens[index], profile)
  if (first === undefined) return { next: index }
  const parts: NamePart[] = [first]
  index += 1
  while (tokens[index]?.kind === 'symbol' && tokens[index]!.text === '.') {
    const nextPart = decodeIdentifierToken(tokens[index + 1], profile)
    if (nextPart === undefined) break
    parts.push(nextPart)
    index += 2
  }
  const name = parts[parts.length - 1]!
  const schema = parts.length >= 2 ? parts[parts.length - 2] : undefined
  const ref: SqlTableReference = {
    name: name.value, nameQuoted: name.quoted,
    ...(schema === undefined ? {} : { schema: schema.value, schemaQuoted: schema.quoted }),
  }
  if (tokens[index]?.kind === 'word' && tokens[index]!.upper === 'AS') index += 1
  const aliasPart = decodeIdentifierToken(tokens[index], profile)
  if (aliasPart === undefined || isAliasStop(tokens[index]!)) return { next: index }
  return { alias: { alias: aliasPart, ref }, next: index + 1 }
}

/**
 * Table aliases declared in the current statement. The scan is intentionally restricted to
 * statement-level FROM/JOIN/UPDATE clauses: those are the qualifiers a column expression can use,
 * and ignoring nested parentheses keeps expression FROM (EXTRACT / TRIM) out of the map.
 */
function statementAliases(tokens: readonly Token[], profile: SqlAuthoringProfile): readonly StatementAlias[] {
  const significant = tokens.filter((token) => token.kind !== 'ws' && token.kind !== 'comment')
  const aliases: StatementAlias[] = []
  let inFrom = false
  let depth = 0
  let index = 0
  while (index < significant.length) {
    const token = significant[index]!
    if (token.kind === 'symbol' && token.text === '(') { depth += 1; index += 1; continue }
    if (token.kind === 'symbol' && token.text === ')') { depth = Math.max(0, depth - 1); index += 1; continue }
    if (depth > 0) { index += 1; continue }
    const upper = token.kind === 'word' ? token.upper : ''
    if (upper === 'FROM' || upper === 'JOIN' || (upper === 'UPDATE' && significant[index - 1]?.upper !== 'FOR' && significant[index - 1]?.upper !== 'KEY' && !inFrom)) {
      if (upper === 'FROM') inFrom = true
      const parsed = parseTableReference(significant, index + 1, profile)
      if (parsed.alias !== undefined) aliases.push(parsed.alias)
      index = Math.max(index + 1, parsed.next)
      continue
    }
    if (inFrom && token.kind === 'symbol' && token.text === ',') {
      const parsed = parseTableReference(significant, index + 1, profile)
      if (parsed.alias !== undefined) aliases.push(parsed.alias)
      index = Math.max(index + 1, parsed.next)
      continue
    }
    if (inFrom && FROM_END_WORDS.has(upper)) inFrom = false
    index += 1
  }
  return aliases
}

function previousSignificant(tokens: readonly Token[], start: number, boundary: number): number {
  let index = Math.min(start, tokens.length - 1)
  while (index >= 0) {
    const token = tokens[index]!
    if (token.end <= boundary && token.kind !== 'ws' && token.kind !== 'comment') return index
    index -= 1
  }
  return -1
}

/** The dotted qualifier immediately before the caret (`u.` / `schema.table.` / `u.or`). */
function qualifierAt(tokens: readonly Token[], pos: number, profile: SqlAuthoringProfile): QualifierContext | 'blocked' | undefined {
  for (const token of tokens) {
    if (token.start >= pos) break
    if (pos <= token.end && (token.kind === 'string' || token.kind === 'comment')) return 'blocked'
  }
  const wordIndex = tokens.findIndex((token) => token.kind === 'word' && token.start < pos && pos <= token.end)
  const from = wordIndex >= 0 ? tokens[wordIndex]!.start : pos
  const before = previousSignificant(tokens, wordIndex >= 0 ? wordIndex - 1 : tokens.length - 1, from)
  if (before < 0 || tokens[before]!.kind !== 'symbol' || tokens[before]!.text !== '.') return undefined
  const chain: NamePart[] = []
  let cursor = previousSignificant(tokens, before - 1, tokens[before]!.start)
  while (cursor >= 0) {
    const part = decodeIdentifierToken(tokens[cursor], profile)
    if (part === undefined) break
    chain.unshift(part)
    const dot = previousSignificant(tokens, cursor - 1, tokens[cursor]!.start)
    if (dot >= 0 && tokens[dot]!.kind === 'symbol' && tokens[dot]!.text === '.') {
      cursor = previousSignificant(tokens, dot - 1, tokens[dot]!.start)
    } else break
  }
  return chain.length === 0 ? undefined : { chain, from }
}

function currentStatementTokens(doc: string, tokens: readonly Token[], pos: number, profile: SqlAuthoringProfile): readonly Token[] {
  try {
    const ranges = statementRanges(doc, profile)
    const index = statementAtCaret(doc, ranges, pos)
    const range = index >= 0 ? ranges[index] : undefined
    if (range === undefined) return []
    return tokens.filter((token) => token.start >= range.start && token.end <= range.end)
  } catch {
    return tokens
  }
}

/**
 * Column completion for qualified names, resolved against the catalog with dialect identifier
 * folding (Oracle upper-case, PostgreSQL lower-case, MySQL/SQLite case-insensitive). It also
 * loads columns on demand, so schemas larger than the eager preload slice still complete every
 * table and alias.
 */
export function sqlCompletionSource(config: SqlCompletionConfig): (context: CompletionContext) => CompletionResult | Promise<CompletionResult | null> | null {
  const { profile, dialect, tables = {}, defaultSchema = '', loadColumns } = config
  if (profile === undefined) return () => null
  const folding = identifierFoldingFor(profile, dialect)
  const inflight = new Map<string, Promise<readonly string[]>>()

  const columnsResult = (columns: readonly string[], from: number): CompletionResult | null => {
    const seen = new Set<string>()
    const options: Completion[] = []
    for (const column of columns) {
      if (seen.has(column)) continue
      seen.add(column)
      options.push(identifierCompletion(column, 'property', profile, dialect))
    }
    return options.length === 0 ? null : { from, options, validFor: IDENTIFIER_PREFIX }
  }

  const tablesResult = (from: number): CompletionResult | null => {
    const names = Object.keys(tables)
    if (names.length === 0) return null
    return {
      from,
      options: names.map((name) => identifierCompletion(name, 'type', profile, dialect)),
      validFor: IDENTIFIER_PREFIX,
    }
  }

  const loadRef = (ref: SqlTableReference): Promise<readonly string[]> => {
    if (loadColumns === undefined) return Promise.resolve([])
    const schema = ref.schema === undefined
      ? (defaultSchema === '' ? undefined : defaultSchema)
      : (ref.schemaQuoted === true ? ref.schema : foldedIdentifier(ref.schema, folding))
    const name = ref.nameQuoted === true ? ref.name : foldedIdentifier(ref.name, folding)
    const canonical: SqlTableReference = {
      name, nameQuoted: ref.nameQuoted === true,
      ...(schema === undefined ? {} : { schema, ...(ref.schemaQuoted === true ? { schemaQuoted: true } : {}) }),
    }
    const key = JSON.stringify([canonical.schema ?? null, canonical.name, canonical.schemaQuoted === true, canonical.nameQuoted === true])
    const running = inflight.get(key)
    if (running !== undefined) return running
    let request: Promise<readonly string[]>
    request = loadColumns(canonical).then(
      (columns) => columns,
      () => [],
    ).finally(() => {
      if (inflight.get(key) === request) inflight.delete(key)
    })
    inflight.set(key, request)
    return request
  }

  const resolveColumns = (ref: SqlTableReference, from: number): CompletionResult | Promise<CompletionResult | null> | null => {
    const schemaMatchesDefault = ref.schema === undefined
      || (defaultSchema !== '' && catalogNameEquals({ value: ref.schema, quoted: ref.schemaQuoted === true }, defaultSchema))
    if (schemaMatchesDefault) {
      const key = findTableKey(tables, { value: ref.name, quoted: ref.nameQuoted === true }, folding)
      if (key !== undefined) {
        const columns = tables[key] ?? []
        if (columns.length > 0) return columnsResult(columns, from)
      }
    }
    if (loadColumns === undefined) return null
    return loadRef(ref).then((columns) => columnsResult(columns, from))
  }

  return (context: CompletionContext) => {
    const doc = context.state.doc.toString()
    const tokens = lexTokens(doc, profile)
    const qualifier = qualifierAt(tokens, context.pos, profile)
    if (qualifier === undefined || qualifier === 'blocked') return null
    const { chain, from } = qualifier
    if (chain.length > 2) return null
    if (chain.length === 1) {
      const part = chain[0]!
      const aliases = statementAliases(currentStatementTokens(doc, tokens, context.pos, profile), profile)
      const alias = aliases.find((candidate) => identifierEquals(part, candidate.alias, folding))
      if (alias !== undefined) return resolveColumns(alias.ref, from)
      if (defaultSchema !== '' && catalogNameEquals(part, defaultSchema)) return tablesResult(from)
      return resolveColumns({ name: part.value, nameQuoted: part.quoted }, from)
    }
    const [schema, table] = chain
    return resolveColumns({ schema: schema!.value, schemaQuoted: schema!.quoted, name: table!.value, nameQuoted: table!.quoted }, from)
  }
}
