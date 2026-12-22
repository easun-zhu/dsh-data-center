/**
 * Pure SQL rules shared by manual execution, Agent tools and prepared approval: splitting
 * (shared/sql-boundaries), lexical classification, read-only gates and AI policy. No product ids
 * appear here; all lexical facts come from the product's SqlAuthoringProfile.
 */
import type { SqlAuthoringProfile, StatementCategory } from '@dsh-data-center/driver-sdk/wire'
import type { AiPolicySettings, RiskLevel } from '../../shared/types.ts'
import { SqlBoundaryError, scanComment, scanQQuote, scanLexicalRun, splitSqlBoundaries } from '../../shared/sql-boundaries.ts'
import { DomainError } from '../errors.ts'

export interface SqlSlice {
  readonly sql: string
  readonly start: number
  readonly end: number
  readonly category: StatementCategory
  readonly risk: RiskLevel
  /** UPDATE/DELETE without a WHERE keyword outside literals and comments. */
  readonly noWhere: boolean
}

function skipLeading(profile: SqlAuthoringProfile, text: string, from: number): number {
  let i = from
  while (i < text.length) {
    const ch = text[i]!
    if (/\s/.test(ch) || ch === '(') { i += 1; continue }
    const scan = scanComment(profile, text, i)
    if (scan !== undefined) { i = scan.end; continue }
    break
  }
  return i
}

function firstKeyword(profile: SqlAuthoringProfile, sql: string): string | undefined {
  const start = skipLeading(profile, sql, 0)
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(start))
  return match?.[0].toUpperCase()
}

/**
 * Keyword skeleton of one statement: comments and the bodies of string, quoted-identifier,
 * dollar-quoted and q-quoted literals become spaces (delimiters of the first three stay); everything
 * else is kept and the length is preserved.
 * Risk regexes must run on this, never on the raw text, because the server lexer treats a comment as
 * whitespace and never looks inside a literal: a FOR followed by a comment then UPDATE locks; an
 * identifier split by a comment is two identifiers (not the ANALYZE modifier); `SELECT 'FOR UPDATE'`
 * is a plain read and `SET note = 'where'` has no WHERE clause.
 */
export function lexicalSkeleton(profile: SqlAuthoringProfile, sql: string): string {
  const chars: string[] = []
  let i = 0
  while (i < sql.length) {
    const comment = scanComment(profile, sql, i)
    const qQuote = comment === undefined ? scanQQuote(profile, sql, i) : undefined
    const scan = comment ?? qQuote ?? scanLexicalRun(profile, sql, i)
    if (scan === undefined) { chars.push(sql[i]!); i += 1; continue }
    const stop = Math.min(scan.end, sql.length)
    // Comments and q-quotes are blanked entirely; quoted runs keep their delimiters (an unterminated
    // run only its opening one), so `'  ' AS x` still reads as a literal followed by a keyword.
    const keepsFirst = comment === undefined && qQuote === undefined
    const keepsLast = keepsFirst && scan.closed && stop - 1 > i && sql[stop - 1] === sql[i]
    const from = keepsFirst ? i + 1 : i
    const to = keepsLast ? stop - 1 : stop
    for (let k = i; k < stop; k += 1) chars.push(k < from || k >= to ? sql[k]! : sql[k] === '\n' ? '\n' : ' ')
    i = stop
  }
  return chars.join('')
}

export interface SqlClassification {
  readonly category: StatementCategory
  readonly risk: RiskLevel
  readonly noWhere: boolean
}

/** Data-modifying statements a CTE body may contain (PostgreSQL, MySQL 8, SQLite 3.34 all allow `WITH … AS (DELETE … RETURNING)`). */
const CTE_DML = /\b(INSERT|UPDATE|DELETE|MERGE)\b/i

export function classifySql(profile: SqlAuthoringProfile, sql: string): SqlClassification {
  const keyword = firstKeyword(profile, sql)
  let category: StatementCategory = keyword === undefined ? 'unknown' : (profile.statementCategories[keyword] ?? 'unknown')
  const skeleton = lexicalSkeleton(profile, sql)
  if (keyword === 'WITH') {
    // A CTE is whatever its body does: a plain `WITH … SELECT` is a read; a data-modifying CTE is
    // classified as the DML it contains so policy and the read-only gate see it as a write.
    const dml = CTE_DML.exec(skeleton)?.[1]?.toUpperCase()
    if (dml !== undefined) category = dml === 'MERGE' ? 'update' : (profile.statementCategories[dml] ?? 'unknown')
    else category = 'read'
  }
  let risk: RiskLevel
  switch (category) {
    case 'read': risk = 'read'; break
    case 'insert': case 'update': case 'delete': case 'create': case 'alter': risk = 'write'; break
    case 'drop': case 'grant': risk = 'danger'; break
    case 'call': case 'maintain': case 'transaction': risk = 'maintain'; break
    // EXPLAIN ANALYZE / ANALYSE executes the statement; PostgreSQL accepts both spellings and no
    // lexical classifier knows every executing modifier, so only a provably plain EXPLAIN is a read.
    case 'explain': risk = /\bANALY[zs]E\b/i.test(skeleton) ? 'write' : 'read'; break
    case 'unknown': default: risk = 'unknown'
  }
  if (category === 'read' && /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b|\bFOR\s+SHARE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b|\bINTO\s+(?:TEMP(?:ORARY)?\s+)?[A-Za-z_"`[]/i.test(skeleton)) risk = 'write'
  const noWhere = (category === 'update' || category === 'delete') && !/\bWHERE\b/i.test(skeleton)
  return { category, risk, noWhere }
}

/**
 * Splits on top-level statement separators while respecting strings, quoted identifiers, comments,
 * dollar quotes, Oracle q-quotes and parentheses; blocks and routine bodies are one piece (see
 * shared/sql-boundaries). Text whose boundaries cannot be known is rejected, never split at a guess.
 */
export function splitSql(sql: string, profile: SqlAuthoringProfile): SqlSlice[] {
  let ranges
  try { ranges = splitSqlBoundaries(sql, profile) } catch (error) {
    if (error instanceof SqlBoundaryError) throw new DomainError('database/bad-request', error.message, { position: error.position })
    throw error
  }
  return ranges.map((range) => ({ ...range, ...classifySql(profile, range.sql) }))
}

export function assertReadOnlyAllowed(slices: readonly SqlSlice[]): void {
  const offending = slices.find((slice) => slice.risk !== 'read')
  if (offending !== undefined) {
    throw new DomainError('database/permission-denied', 'This connection is read-only; only read statements are allowed.', {
      category: offending.category, risk: offending.risk,
    })
  }
}

export interface PolicyDecision {
  readonly allowed: boolean
  readonly deniedCategory?: StatementCategory
  readonly needsConfirmation: boolean
  readonly noWhere: boolean
}

const CATEGORY_POLICY: Readonly<Partial<Record<StatementCategory, keyof AiPolicySettings>>> = {
  insert: 'allowInsert', update: 'allowUpdate', delete: 'allowDelete', create: 'allowCreate', alter: 'allowAlter',
  drop: 'allowDrop', grant: 'allowGrant', call: 'allowCall', maintain: 'allowMaintain', transaction: 'allowOther', unknown: 'allowOther',
}

export function policyDecision(slices: readonly SqlSlice[], policy: AiPolicySettings): PolicyDecision {
  let needsConfirmation = false
  let noWhere = false
  for (const slice of slices) {
    if (slice.risk === 'read') continue
    const key = CATEGORY_POLICY[slice.category]
    if (key === undefined || policy[key] !== true) return { allowed: false, deniedCategory: slice.category, needsConfirmation: false, noWhere: false }
    if (slice.noWhere) noWhere = true
    if (noWhere && policy.confirmNoWhere) needsConfirmation = true
    if (policy.confirmBeforeRun) needsConfirmation = true
  }
  return { allowed: true, needsConfirmation, noWhere }
}

export function summarizeSql(sql: string, max = 180): string {
  const compact = sql.replace(/\s+/g, ' ').trim()
  return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`
}
