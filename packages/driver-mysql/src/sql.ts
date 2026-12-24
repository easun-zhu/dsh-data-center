/**
 * Lexical helpers for MySQL SQL: leading keyword scanning, bounded reads, transaction effects.
 * The scanner itself comes from the SDK and is driven by the manifest's comment facts.
 */
import {
  leadingKeyword as scanLeadingKeyword, leadingStatement as scanLeadingStatement, transactionEffect, type TransactionEffect, type TransactionRules,
} from '@dsh-data-center/driver-sdk/runtime'
import { IMPLICIT_COMMIT_KEYWORDS, mysqlAuthoring } from './manifest.ts'

export const PAGE_ALIAS = 'dc_page'
export const PAGEABLE_KEYWORDS: ReadonlySet<string> = new Set(['SELECT', 'VALUES', 'TABLE'])

/** MySQL comment syntax for the shared scanner: `-- ` (whitespace required) and `#` line comments, non-nested slash-star blocks, `/*!` executable. */
export const MYSQL_TRIVIA = Object.freeze({
  lineComments: mysqlAuthoring.lineComments,
  blockComments: mysqlAuthoring.blockComments,
  lineCommentRequiresWhitespace: mysqlAuthoring.lineCommentRequiresWhitespace,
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
  return keyword !== undefined && PAGEABLE_KEYWORDS.has(keyword)
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer.`)
  return value
}

/**
 * Wrap a read as a derived table capped at `limit + 1` rows. The extra row tells the caller that
 * more rows exist without transferring them; `offset` re-runs the original read for later batches.
 */
export function paginateRead(sql: string, limit: number, offset: number): string {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit >= Number.MAX_SAFE_INTEGER) throw new RangeError('limit must be a non-negative safe integer.')
  nonNegativeInteger(offset, 'offset')
  let body = sql.trim()
  while (body.endsWith(';')) body = body.slice(0, -1).trimEnd()
  return `SELECT * FROM (${body}) AS \`${PAGE_ALIAS}\` LIMIT ${limit + 1} OFFSET ${offset}`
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

export function isTruthyFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'ON' || value === 'on' || value === 'true'
}
