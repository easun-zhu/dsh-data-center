/**
 * Lexical helpers for MySQL-family SQL: leading keyword scanning, bounded reads, transaction effects.
 * The scanner itself comes from the SDK and is driven by the manifest's comment facts.
 */
import type { IsolationLevel } from '@dsh-data-center/driver-sdk/wire'
import {
  leadingKeyword as scanLeadingKeyword, leadingStatement as scanLeadingStatement, transactionEffect, type TransactionEffect, type TransactionRules,
} from '@dsh-data-center/driver-sdk/runtime'
import { scanLexicalRun, tokenizeSql } from '@dsh-data-center/driver-sdk/sql'
import { IMPLICIT_COMMIT_KEYWORDS, mysqlAuthoring } from './authoring.ts'

export const PAGE_ALIAS = 'dc_page'
/** Statements a derived-table wrapper can cap; `WITH` joins them when its main statement is a read (see `isPaginateCandidate`). */
export const PAGEABLE_KEYWORDS: ReadonlySet<string> = new Set(['SELECT', 'VALUES', 'TABLE', 'WITH'])

/** MySQL comment syntax for the shared scanner: `-- ` (whitespace required) and `#` line comments, non-nested slash-star blocks, `/*!` executable. */
export const MYSQL_TRIVIA = Object.freeze({
  lineComments: mysqlAuthoring.lineComments,
  blockComments: mysqlAuthoring.blockComments,
  lineCommentRequiresWhitespace: mysqlAuthoring.lineCommentRequiresWhitespace,
  lineCommentWhitespaceMarkers: mysqlAuthoring.lineCommentWhitespaceMarkers,
  executableComments: mysqlAuthoring.executableComments,
})

/** First SQL keyword, ignoring leading whitespace and comments. Returns undefined for (, literals, etc. */
export function leadingKeyword(sql: string): string | undefined {
  return scanLeadingKeyword(sql, MYSQL_TRIVIA)
}

/** SQL text after leading trivia (comments/whitespace), preserving the original case. */
export function leadingStatement(sql: string): string {
  return scanLeadingStatement(sql, MYSQL_TRIVIA)
}

export function isPaginateCandidate(sql: string): boolean {
  const keyword = leadingKeyword(sql)
  if (keyword === undefined || !PAGEABLE_KEYWORDS.has(keyword)) return false
  // `WITH … SELECT` is a read and nests as a derived table; `WITH … INSERT/UPDATE/DELETE/REPLACE` is DML and must not be wrapped.
  return keyword === 'WITH' ? mainStatementOfWith(sql) === 'SELECT' : true
}

/**
 * The main statement of a `WITH` query: the first top-level (depth 0) DML keyword after the CTE list.
 * CTE bodies sit inside parentheses, so they never match; a CTE cannot be named with a reserved word.
 */
export function mainStatementOfWith(sql: string): 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'REPLACE' | undefined {
  let tokens
  try { tokens = tokenizeSql(mysqlAuthoring, sql) } catch { return undefined }
  let afterWith = false
  let previous: string | undefined
  for (const token of tokens) {
    if (token.kind !== 'word' || token.depth !== 0) continue
    if (!afterWith) { afterWith = token.upper === 'WITH'; continue }
    // `FOR UPDATE` / `FOR SHARE` is a locking clause of the read in front of it, not a DML keyword of its own.
    if (previous !== 'FOR' && DML_KEYWORDS.has(token.upper)) return token.upper as 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'REPLACE'
    previous = token.upper
  }
  return undefined
}
const DML_KEYWORDS: ReadonlySet<string> = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE'])

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer.`)
  return value
}

/**
 * Wrap a read as a derived table capped at `limit + 1` rows. The extra row tells the caller that
 * more rows exist without transferring them; `offset` re-runs the original read for later batches.
 * A trailing `;` is dropped and a statement that ends in a line comment (`SELECT 1 -- note`) gets a
 * newline first, so the wrapper's `) AS dc_page LIMIT …` is not swallowed by that comment.
 */
export function paginateRead(sql: string, limit: number, offset: number): string {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit >= Number.MAX_SAFE_INTEGER) throw new RangeError('limit must be a non-negative safe integer.')
  nonNegativeInteger(offset, 'offset')
  let body = sql.trim()
  body = stripTrailingSemicolons(body).trim()
  if (endsWithLineComment(body)) body += '\n'
  return `SELECT * FROM (${body}) AS \`${PAGE_ALIAS}\` LIMIT ${limit + 1} OFFSET ${offset}`
}

/** A same-length copy with comments, strings and quoted identifiers blanked. Only code characters survive. */
function maskLexicalRuns(sql: string): string {
  const chars = sql.split('')
  let index = 0
  while (index < sql.length) {
    const scan = scanLexicalRun(mysqlAuthoring, sql, index)
    if (scan === undefined) { index += 1; continue }
    const end = Math.min(scan.end, sql.length)
    for (let at = index; at < end; at += 1) {
      if (chars[at] !== '\n' && chars[at] !== '\r') chars[at] = ' '
    }
    index = Math.max(end, index + 1)
  }
  return chars.join('')
}

/** Drop every top-level statement terminator that is followed only by whitespace/comments. */
function stripTrailingSemicolons(sql: string): string {
  const chars = sql.split('')
  for (;;) {
    const masked = maskLexicalRuns(chars.join(''))
    const trimmed = masked.replace(/\s+$/u, '')
    if (trimmed === '' || trimmed[trimmed.length - 1] !== ';') return chars.join('')
    chars[trimmed.length - 1] = ' '
  }
}

/** True when the text's last lexical run is a `-- …` / `# …` comment that reaches the end without a newline. */
function endsWithLineComment(body: string): boolean {
  let index = 0
  let last: { readonly start: number; readonly end: number } | undefined
  while (index < body.length) {
    const scan = scanLexicalRun(mysqlAuthoring, body, index)
    if (scan === undefined) { index += 1; continue }
    last = { start: index, end: scan.end }
    index = scan.end
  }
  if (last === undefined || last.end < body.length) return false
  const marker = body.slice(last.start, last.start + 2)
  return marker === '--' || marker.startsWith('#')
}

/** The manifest's implicit-commit keywords, so the manual mirror and core's policy never disagree. */
const IMPLICIT_COMMIT_KEYWORD_SET: ReadonlySet<string> = new Set(IMPLICIT_COMMIT_KEYWORDS)

function isTemporaryTableDdl(keyword: string, statement: string): boolean {
  return (keyword === 'CREATE' || keyword === 'DROP') && /^(?:CREATE|DROP)\s+TEMPORARY\s+TABLE\b/i.test(statement)
}

/**
 * MySQL statements that implicitly end an active transaction. Temporary-table DDL is the one
 * common exception in the CREATE/DROP family. This only feeds the manual fallback used when
 * `@@session.in_transaction` is unavailable; on MySQL 8 the server is always asked.
 */
export function causesImplicitCommit(sql: string): boolean {
  const keyword = leadingKeyword(sql)
  return keyword !== undefined && IMPLICIT_COMMIT_KEYWORD_SET.has(keyword) && !isTemporaryTableDdl(keyword, leadingStatement(sql))
}

const TRANSACTION_RULES: TransactionRules = {
  keyword: leadingKeyword,
  statement: leadingStatement,
  implicitCommit: (keyword, statement) => IMPLICIT_COMMIT_KEYWORD_SET.has(keyword) && !isTemporaryTableDdl(keyword, statement),
  extra: (keyword, statement) => {
    if (keyword === 'XA' || keyword === 'USE' || keyword === 'SAVEPOINT' || keyword === 'RELEASE') return 'unchanged'
    // START without TRANSACTION (START SLAVE / REPLICA, START GROUP_REPLICATION) is maintenance, not transaction
    // control, but the server ends an explicit transaction for it; mirror that instead of guessing.
    // START TRANSACTION itself falls through to the shared rule.
    if (keyword === 'START') return /^START\s+TRANSACTION\b/i.test(statement) ? undefined : 'end'
    return undefined
  },
}

/**
 * Transaction effect of a statement for the manual fallback used when the server cannot be asked.
 * Server truth (when available) wins in `inTransaction()`; this only mirrors the obvious transitions.
 */
export function mysqlTransactionEffect(sql: string): TransactionEffect {
  return transactionEffect(sql, TRANSACTION_RULES)
}

/** `REPEATABLE READ`, `REPEATABLE-READ` (the @@variable spelling) and friends as the SDK spells them; undefined for anything else. */
export function isolationLevelOfMysql(level: string): IsolationLevel | undefined {
  switch (level.trim().toUpperCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ')) {
    case 'READ UNCOMMITTED': return 'read-uncommitted'
    case 'READ COMMITTED': return 'read-committed'
    case 'REPEATABLE READ': return 'repeatable-read'
    case 'SERIALIZABLE': return 'serializable'
    default: return undefined
  }
}

/**
 * `SET [GLOBAL | SESSION | @@session.] TRANSACTION ISOLATION LEVEL x`: the scope tells whether the level
 * applies to the session default or (bare `SET TRANSACTION`) to the next transaction only. `@@transaction_isolation`
 * does not reflect the next-transaction override, so the session tracks it from these statements.
 */
export function isolationFromSetTransaction(sql: string): { readonly scope: 'session' | 'next'; readonly level: IsolationLevel } | undefined {
  const statement = leadingStatement(sql)
  const match = /^SET\s+(?:(GLOBAL|SESSION|LOCAL|@@(?:global|session)\.)\s+)?TRANSACTION\s+ISOLATION\s+LEVEL\s+([A-Z ]+?)\s*(?:;|$)/i.exec(statement)
  if (match !== null) {
    const scope = (match[1] ?? '').toUpperCase()
    // A GLOBAL change does not touch this session's default; nothing to track.
    if (scope === 'GLOBAL' || scope === '@@GLOBAL.') return undefined
    const level = isolationLevelOfMysql(match[2] ?? '')
    return level === undefined ? undefined : { scope: scope === '' ? 'next' : 'session', level }
  }
  const variable = /^SET\s+(?:SESSION\s+)?@@(?:session\.)?transaction_isolation\s*=?\s*'([A-Z-]+)'/i.exec(statement)
  if (variable === null) return undefined
  const level = isolationLevelOfMysql((variable[1] ?? '').replace('-', ' '))
  return level === undefined ? undefined : { scope: 'session', level }
}

/**
 * True for a SET statement assigning `sql_mode` anywhere in its assignment list: the session
 * re-reads the mode to pick its literal escaping. The check is deliberately conservative about
 * strings/comments (a false positive only costs one read of @@sql_mode; a false negative leaves a
 * stale dialect).
 */
export function setsSqlMode(sql: string): boolean {
  return leadingKeyword(sql) === 'SET' && /\bsql_mode\b/i.test(leadingStatement(sql))
}

/** Statements that can change `sql_mode` without naming it directly in the submitted text. */
export function mayChangeSqlMode(sql: string): boolean {
  const keyword = leadingKeyword(sql)
  if (keyword === 'SET') return setsSqlMode(sql)
  return keyword === 'CALL' || keyword === 'EXECUTE' || keyword === 'DO' || keyword === 'RESET'
}

/** Offsets of every `?` placeholder that binds a parameter: strings, quoted identifiers and comments are skipped. */
export function placeholderPositions(sql: string): number[] {
  const positions: number[] = []
  let index = 0
  while (index < sql.length) {
    const scan = scanLexicalRun(mysqlAuthoring, sql, index)
    if (scan !== undefined) { index = scan.closed ? scan.end : sql.length; continue }
    if (sql[index] === '?') positions.push(index)
    index += 1
  }
  return positions
}

export function isTruthyFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'ON' || value === 'on' || value === 'true'
}

/** How the session's `sql_mode` lets a string literal escape a quote / control character. */
export type StringEscapes = 'backslash' | 'standard'

/** `NO_BACKSLASH_ESCAPES` makes the backslash an ordinary character: only `'` doubling remains. */
export function stringEscapesFromSqlMode(sqlMode: string): StringEscapes {
  const modes = sqlMode.split(',').map((mode) => mode.trim().toUpperCase())
  return modes.includes('NO_BACKSLASH_ESCAPES') ? 'standard' : 'backslash'
}
