/**
 * Lexical helpers driven by the manifest's `SqlAuthoringProfile` facts: identifier quoting, the leading
 * keyword after comments, and the transaction effect of a control statement. Pure text, no policy.
 */
import type { SqlAuthoringProfile } from './wire.ts'

/** Quotes one identifier with the dialect's quote character, doubling occurrences of it inside the name (`[name]]x]` for brackets). */
export function quoteIdentifier(name: string, quote: '"' | '`' | '['): string {
  if (typeof name !== 'string') throw new TypeError('An identifier must be a string.')
  if (quote === '[') return `[${name.replaceAll(']', ']]')}]`
  return `${quote}${name.replaceAll(quote, `${quote}${quote}`)}${quote}`
}

export type SqlTriviaSyntax = Pick<SqlAuthoringProfile, 'lineComments' | 'blockComments'>
  & Pick<SqlAuthoringProfile, 'lineCommentRequiresWhitespace' | 'lineCommentWhitespaceMarkers' | 'executableComments'>

export interface LeadingTokenOptions {
  /** Skip leading `(` before the keyword (dialects whose reads may open with a parenthesis). */
  readonly skipParentheses?: boolean
}

/** True when this line-comment marker requires whitespace/control after it. Marker-level facts win over the legacy boolean. */
export function lineCommentRequiresWhitespace(syntax: Pick<SqlAuthoringProfile, 'lineCommentRequiresWhitespace' | 'lineCommentWhitespaceMarkers'>, marker: string): boolean {
  if (syntax.lineCommentWhitespaceMarkers !== undefined) return syntax.lineCommentWhitespaceMarkers.includes(marker)
  return syntax.lineCommentRequiresWhitespace === true
}

/** The whitespace/control test shared by boundary and skeleton scanners. End of input counts as a boundary. */
export function lineCommentBoundaryAt(sql: string, after: number): boolean {
  if (after >= sql.length) return true
  return /[\s\u0000-\u001f]/.test(sql[after]!)
}

/** Index just past the comment at `index`, or -1 when none starts there. Nested only when the profile says so. */
export function skipCommentAt(syntax: SqlTriviaSyntax, sql: string, index: number): number {
  const line = syntax.lineComments.find((marker) => sql.startsWith(marker, index))
  if (line !== undefined) {
    if (lineCommentRequiresWhitespace(syntax, line) && !lineCommentBoundaryAt(sql, index + line.length)) return -1
    const rest = /[\n\r]/.exec(sql.slice(index + line.length))
    return rest === null ? sql.length : index + line.length + rest.index + 1
  }
  const block = syntax.blockComments.find((marker) => sql.startsWith(marker.start, index))
  if (block !== undefined) {
    index += block.start.length
    if (block.nested !== true) {
      const end = sql.indexOf(block.end, index)
      return end < 0 ? sql.length : end + block.end.length
    }
    let depth = 1
    while (index < sql.length && depth > 0) {
      if (sql.startsWith(block.start, index)) { depth += 1; index += block.start.length }
      else if (sql.startsWith(block.end, index)) { depth -= 1; index += block.end.length }
      else index += 1
    }
    return index
  }
  return -1
}

/**
 * For an executable-comment run at `from`, the first body position that is SQL code (after the
 * optional version digits), or undefined when `from` is not an executable comment. `end` is the
 * first position after its closing marker and `bodyEnd` the start of that marker.
 */
function executableCodeRange(syntax: SqlTriviaSyntax, sql: string, from: number): { readonly codeFrom: number; readonly bodyEnd: number; readonly end: number } | undefined {
  const opener = syntax.executableComments?.find((marker) => marker.length > 0 && sql.startsWith(marker, from))
  if (opener === undefined) return undefined
  const block = syntax.blockComments.find((candidate) => candidate.start.length <= opener.length && opener.startsWith(candidate.start))
  const closer = block?.end ?? '*/'
  const close = sql.indexOf(closer, from + opener.length)
  const bodyEnd = close < 0 ? sql.length : close
  const afterOpener = from + opener.length
  const version = /^\d{5,6}/.exec(sql.slice(afterOpener, Math.min(bodyEnd, afterOpener + 6)))
  return { codeFrom: afterOpener + (version?.[0].length ?? 0), bodyEnd, end: close < 0 ? sql.length : close + closer.length }
}

/** First SQL keyword, upper-cased, after whitespace and comments; undefined for literals and other tokens. */
export function leadingKeyword(sql: string, syntax: SqlTriviaSyntax, options: LeadingTokenOptions = {}): string | undefined {
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(skipLeadingTrivia(sql, syntax, options)))
  return match?.[0].toUpperCase()
}

/** SQL text after leading trivia, original case preserved (for statement-level regexes). */
export function leadingStatement(sql: string, syntax: SqlTriviaSyntax, options: LeadingTokenOptions = {}): string {
  return sql.slice(skipLeadingTrivia(sql, syntax, options))
}

/** Index of the first character that is not whitespace or a comment (every comment, executable ones included, is trivia here). */
export function skipLeadingTrivia(sql: string, syntax: SqlTriviaSyntax, options: LeadingTokenOptions = {}): number {
  let index = 0
  const n = sql.length
  while (index < n) {
    const ch = sql[index]!
    if (/\s/.test(ch) || (options.skipParentheses === true && ch === '(')) { index += 1; continue }
    const executable = executableCodeRange(syntax, sql, index)
    if (executable !== undefined) {
      // The optional version is not SQL. The body is: continue at its first real code position.
      let code = executable.codeFrom
      while (code < executable.bodyEnd && /\s/.test(sql[code]!)) code += 1
      index = code >= executable.bodyEnd ? executable.end : code
      continue
    }
    const next = skipCommentAt(syntax, sql, index)
    if (next < 0) break
    index = next
  }
  return index
}

/**
 * Whether text the server reports as "currently running" is the statement we sent: whitespace is
 * normalised and only the first 100 characters count, because some listings truncate the text.
 */
export function sameStatement(serverText: string, sql: string): boolean {
  const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim()
  const a = normalize(serverText)
  const b = normalize(sql)
  return a !== '' && b !== '' && a.slice(0, 100) === b.slice(0, 100)
}

/** What a successfully executed statement did to an open transaction. */
export type TransactionEffect = 'begin' | 'end' | 'unchanged'

export interface TransactionRules {
  /** Leading keyword scanner bound to the dialect's comment syntax. */
  readonly keyword: (sql: string) => string | undefined
  /** Statement text without leading trivia. */
  readonly statement: (sql: string) => string
  /** Statements that implicitly commit (DDL). Receives the leading keyword and the trimmed statement. */
  readonly implicitCommit: (keyword: string, statement: string) => boolean
  /** Dialect-specific statements; return undefined to fall through to the shared rules. */
  readonly extra?: (keyword: string, statement: string) => TransactionEffect | undefined
}

/**
 * Shared control-statement rules every dialect agrees on: BEGIN / START TRANSACTION begin; COMMIT / END /
 * ABORT end (AND CHAIN begins again); ROLLBACK TO SAVEPOINT leaves the transaction as it is; SET autocommit = 1
 * ends; DDL named by `implicitCommit` ends. Everything else is `unchanged`.
 */
export function transactionEffect(sql: string, rules: TransactionRules): TransactionEffect {
  const keyword = rules.keyword(sql)
  if (keyword === undefined) return 'unchanged'
  const statement = rules.statement(sql)
  const extra = rules.extra?.(keyword, statement)
  if (extra !== undefined) return extra
  switch (keyword) {
    case 'BEGIN':
      return 'begin'
    case 'START':
      return /^START\s+TRANSACTION\b/i.test(statement) ? 'begin' : 'unchanged'
    case 'COMMIT': case 'END': case 'ABORT':
      return /\bAND\s+CHAIN\b/i.test(statement) ? 'begin' : 'end'
    case 'ROLLBACK':
      if (/^(?:ROLLBACK|ABORT)\b(?:\s+(?:WORK|TRANSACTION))?\s+TO\b/i.test(statement)) return 'unchanged'
      return /\bAND\s+CHAIN\b/i.test(statement) ? 'begin' : 'end'
    case 'SAVEPOINT': case 'RELEASE':
      return 'unchanged'
    case 'SET':
      return /\bautocommit\s*=\s*(?:1|ON|TRUE)\b/i.test(statement) ? 'end' : 'unchanged'
    default:
      return rules.implicitCommit(keyword, statement) ? 'end' : 'unchanged'
  }
}

/** The `implicitCommit` predicate derived from a profile's `implicitCommitKeywords` (upper-case, matched on the leading keyword). */
export function implicitCommitFromProfile(profile: Pick<SqlAuthoringProfile, 'implicitCommitKeywords'>): (keyword: string, _statement: string) => boolean {
  const words = new Set(profile.implicitCommitKeywords.map((word) => word.toUpperCase()))
  return (keyword) => words.has(keyword)
}
