/**
 * SQL editor object navigation: decode the identifier under the pointer and resolve it against
 * catalog objects. This stays independent of CodeMirror and stores so the click semantics are
 * directly testable.
 */
import type { ObjectInfo, ObjectKind, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { lexTokens, type Token } from './sql.ts'

export interface SqlNamePart {
  readonly value: string
  readonly quoted: boolean
}

export interface SqlIdentifier {
  readonly parts: readonly SqlNamePart[]
  /** Exact document span of the complete identifier chain. */
  readonly from: number
  readonly to: number
}

export interface SqlObjectLookup {
  /** Schema/database exactly as requested, or the catalog's default schema. */
  readonly schema: string
  readonly schemaQuoted: boolean
  readonly name: SqlNamePart
}

export interface LoadedSqlObjects {
  readonly namespace: string
  readonly objects: readonly ObjectInfo[]
}

export interface ResolvedSqlObject {
  readonly namespace: string
  readonly object: ObjectInfo
}

const NAVIGABLE_KINDS: readonly ObjectKind[] = ['table', 'view', 'materialized-view', 'foreign-table', 'synonym']

function identifierToken(token: Token | undefined): token is Token {
  return token !== undefined && (token.kind === 'word' || token.kind === 'identifier')
}

function previousToken(tokens: readonly Token[], at: number): number {
  let index = at - 1
  while (index >= 0 && (tokens[index]!.kind === 'ws' || tokens[index]!.kind === 'comment')) index -= 1
  return index
}

function nextToken(tokens: readonly Token[], at: number): number {
  let index = at + 1
  while (index < tokens.length && (tokens[index]!.kind === 'ws' || tokens[index]!.kind === 'comment')) index += 1
  return index
}

function decodedPart(token: Token, profile: SqlAuthoringProfile): SqlNamePart {
  if (token.kind !== 'identifier') return { value: token.text, quoted: false }
  const open = profile.identifierQuote
  const close = open === '[' ? ']' : open
  if (!token.text.startsWith(open) || !token.text.endsWith(close)) return { value: token.text, quoted: true }
  return { value: token.text.slice(1, -1).replaceAll(close + close, close), quoted: true }
}

/**
 * The dotted identifier chain containing `offset`, if any. Strings, comments and punctuation are
 * never candidates; whitespace around dots is accepted (`app . orders`).
 */
export function sqlIdentifierAt(sql: string, profile: SqlAuthoringProfile, offset: number): SqlIdentifier | undefined {
  if (!Number.isFinite(offset) || offset < 0 || offset > sql.length) return undefined
  const tokens = lexTokens(sql, profile)
  const hit = tokens.findIndex((token) => identifierToken(token) && token.start <= offset && offset <= token.end)
  if (hit < 0) return undefined
  let first = hit
  let last = hit
  let dot = previousToken(tokens, first)
  while (dot >= 0 && tokens[dot]!.kind === 'symbol' && tokens[dot]!.text === '.') {
    const part = previousToken(tokens, dot)
    if (!identifierToken(tokens[part])) break
    first = part
    dot = previousToken(tokens, first)
  }
  dot = nextToken(tokens, last)
  while (dot < tokens.length && tokens[dot]!.kind === 'symbol' && tokens[dot]!.text === '.') {
    const part = nextToken(tokens, dot)
    if (!identifierToken(tokens[part])) break
    last = part
    dot = nextToken(tokens, last)
  }
  const parts: SqlNamePart[] = []
  for (let index = first; index <= last; index += 1) {
    const token = tokens[index]!
    if (identifierToken(token)) parts.push(decodedPart(token, profile))
  }
  return { parts, from: tokens[first]!.start, to: tokens[last]!.end }
}

/** True when the clicked token is an unquoted SQL keyword rather than an object reference. */
export function isSqlKeywordIdentifier(identifier: SqlIdentifier, profile: SqlAuthoringProfile): boolean {
  if (identifier.parts.length !== 1) return false
  const part = identifier.parts[0]!
  return !part.quoted && profile.keywords.some((keyword) => keyword.toUpperCase() === part.value.toUpperCase())
}

/**
 * Candidate object references in priority order:
 *   schema.table → schema.table.column (table is one level left) → table.column (the table qualifier).
 * The fallbacks make Ctrl/Cmd-click work on both a table name and its qualifier before a column.
 */
export function sqlObjectLookups(identifier: SqlIdentifier, defaultSchema: string): readonly SqlObjectLookup[] {
  const parts = identifier.parts
  if (parts.length === 0) return []
  const out: SqlObjectLookup[] = []
  const seen = new Set<string>()
  const add = (schema: string, schemaQuoted: boolean, name: SqlNamePart): void => {
    if (schema === '' || name.value === '') return
    const key = `${schemaQuoted ? 'q' : 'u'}:${schema.toLowerCase()}\u0000${name.quoted ? 'q' : 'u'}:${name.value.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ schema, schemaQuoted, name })
  }
  const last = parts.at(-1)!
  if (parts.length === 1) {
    add(defaultSchema, true, last)
  } else {
    const schema = parts.at(-2)!
    add(schema.value, schema.quoted, last)
    if (parts.length >= 3) {
      const owner = parts.at(-3)!
      add(owner.value, owner.quoted, schema)
    }
    add(defaultSchema, true, parts[0]!)
  }
  return out
}

/** Resolve one user-typed schema against the catalog's actual namespace spelling. */
export function matchSqlNamespace(namespaces: readonly string[], lookup: Pick<SqlObjectLookup, 'schema' | 'schemaQuoted'>): string | undefined {
  if (namespaces.includes(lookup.schema)) return lookup.schema
  if (lookup.schemaQuoted) return undefined
  const lower = lookup.schema.toLowerCase()
  return namespaces.find((name) => name.toLowerCase() === lower)
}

function sameSqlName(part: SqlNamePart, actual: string): boolean {
  return part.quoted ? actual === part.value : actual.toLowerCase() === part.value.toLowerCase()
}

/** Prefer executable relation objects if a namespace contains colliding names of different kinds. */
export function sqlObjectOf(objects: readonly ObjectInfo[], name: SqlNamePart): ObjectInfo | undefined {
  for (const kind of NAVIGABLE_KINDS) {
    const found = objects.find((object) => object.kind === kind && sameSqlName(name, object.name))
    if (found !== undefined) return found
  }
  return undefined
}

/** Resolve all candidate interpretations in order, stopping at the first actual catalog object. */
export async function resolveSqlObject(
  identifier: SqlIdentifier,
  defaultSchema: string,
  load: (lookup: SqlObjectLookup) => Promise<LoadedSqlObjects | undefined>,
): Promise<ResolvedSqlObject | undefined> {
  for (const lookup of sqlObjectLookups(identifier, defaultSchema)) {
    const loaded = await load(lookup)
    if (loaded === undefined) continue
    const object = sqlObjectOf(loaded.objects, lookup.name)
    if (object !== undefined) return { namespace: loaded.namespace, object }
  }
  return undefined
}

/** Synchronous completion-schema check used only for the Ctrl/Cmd-hover pointer. */
export function hasSqlCompletionObject(
  identifier: SqlIdentifier,
  defaultSchema: string,
  namespace: Readonly<Record<string, readonly string[]>>,
): boolean {
  const names = Object.keys(namespace)
  return sqlObjectLookups(identifier, defaultSchema).some((lookup) => {
    const sameSchema = lookup.schema === defaultSchema
      || (!lookup.schemaQuoted && lookup.schema.toLowerCase() === defaultSchema.toLowerCase())
    return sameSchema && names.some((name) => sameSqlName(lookup.name, name))
  })
}
