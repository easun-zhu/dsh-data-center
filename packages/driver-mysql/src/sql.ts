/** Lexical helpers for MySQL SQL: leading keyword scanning, bounded reads, transaction effects. */

export const PAGE_ALIAS = 'dc_page'
export const PAGEABLE_KEYWORDS: ReadonlySet<string> = new Set(['SELECT', 'VALUES', 'TABLE'])

function skipTrivia(sql: string, from: number): number {
  let i = from
  while (i < sql.length) {
    const ch = sql[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\uFEFF') { i += 1; continue }
    if (ch === '#' || (ch === '-' && sql[i + 1] === '-')) {
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      return end < 0 ? sql.length : skipTrivia(sql, end + 2)
    }
    break
  }
  return i
}

/** First SQL keyword, ignoring leading whitespace and comments. Returns undefined for (, literals, etc. */
export function leadingKeyword(sql: string): string | undefined {
  const start = skipTrivia(sql, 0)
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(start))
  return match?.[0].toUpperCase()
}

/** SQL text after leading trivia (comments/whitespace), preserving the original case. */
export function leadingStatement(sql: string): string {
  return sql.slice(skipTrivia(sql, 0))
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

const IMPLICIT_COMMIT_KEYWORDS: ReadonlySet<string> = new Set([
  'ALTER', 'CREATE', 'DROP', 'RENAME', 'TRUNCATE', 'GRANT', 'REVOKE',
  'ANALYZE', 'OPTIMIZE', 'REPAIR', 'CHECK', 'FLUSH', 'LOCK', 'UNLOCK',
])

/**
 * MySQL statements that implicitly end an active transaction. Temporary-table DDL is the one
 * common exception in the CREATE/DROP family. This only feeds the manual fallback used when
 * `@@session.in_transaction` is unavailable; on MySQL 8 the server is always asked.
 */
export function causesImplicitCommit(sql: string): boolean {
  const keyword = leadingKeyword(sql)
  if (keyword === undefined || !IMPLICIT_COMMIT_KEYWORDS.has(keyword)) return false
  if (keyword === 'CREATE' || keyword === 'DROP') {
    if (/^(?:CREATE|DROP)\s+TEMPORARY\s+TABLE\b/i.test(leadingStatement(sql))) return false
  }
  return true
}

/**
 * Manual transaction flag after a successful statement. Server truth (when available) wins in
 * `inTransaction()`; this only mirrors the obvious state transitions.
 */
export function nextManualTransaction(sql: string, current: boolean): boolean {
  const keyword = leadingKeyword(sql)
  if (keyword === undefined) return current
  const statement = leadingStatement(sql)
  if (keyword === 'BEGIN') return true
  if (keyword === 'START') return /^START\s+TRANSACTION\b/i.test(statement) ? true : false
  if (keyword === 'COMMIT') return /\bAND\s+CHAIN\b/i.test(statement) ? true : false
  if (keyword === 'ROLLBACK') {
    if (/^ROLLBACK\s+(?:WORK\s+)?TO\b/i.test(statement)) return current
    return /\bAND\s+CHAIN\b/i.test(statement) ? true : false
  }
  if (keyword === 'SET') {
    if (/\bautocommit\s*=\s*(?:1|ON|TRUE)\b/i.test(statement)) return false
    return current
  }
  if (keyword === 'SAVEPOINT' || keyword === 'RELEASE' || keyword === 'XA' || keyword === 'USE') return current
  if (causesImplicitCommit(sql)) return false
  return current
}

export function isTruthyFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'ON' || value === 'on' || value === 'true'
}
