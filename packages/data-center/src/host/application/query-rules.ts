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
  /** Every statement category the policy gate must authorize; see {@link SqlClassification.categories}. */
  readonly categories: readonly StatementCategory[]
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
  /**
   * Every statement category the policy gate must authorize. For an ordinary statement this is
   * `[category]`. For a `WITH` statement it lists each data-modifying statement category found in
   * source order (e.g. `['delete', 'insert']` for a DELETE CTE attached to an INSERT, or `['update']`
   * for `WITH ... UPDATE`). A read-only CTE has `['read']`.
   */
  readonly categories: readonly StatementCategory[]
  readonly risk: RiskLevel
  readonly noWhere: boolean
}

/** Data-modifying statements a CTE body may contain (PostgreSQL, MySQL 8, SQLite 3.34 all allow `WITH … AS (DELETE … RETURNING)`). */
const CTE_DML = /\b(INSERT|UPDATE|DELETE|MERGE)\b/i
const DML_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE'])
/** Words that make a following DML word part of another clause, not a data-modifying statement. */
const DML_MODIFIER_WORDS = new Set([
  'FOR', 'DO', 'KEY', 'THEN', 'ELSE', 'WHEN', 'BEFORE', 'AFTER', 'ON', 'AS',
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'INTO', 'VALUES', 'TABLE', 'SET', 'UNION', 'ALL', 'DISTINCT',
  'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'RETURNING', 'WITH', 'RECURSIVE', 'AND', 'OR', 'NOT',
])

interface SkeletonToken {
  readonly kind: 'word' | 'open' | 'close' | 'semi'
  readonly upper: string
  readonly depth: number
}

function isSkeletonWordStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_'
}

function isSkeletonWordChar(ch: string): boolean {
  return isSkeletonWordStart(ch) || (ch >= '0' && ch <= '9') || ch === '$'
}

/** Words, parentheses and semicolons of the keyword skeleton with their nesting depth. */
function skeletonTokens(skeleton: string): SkeletonToken[] {
  const tokens: SkeletonToken[] = []
  let depth = 0
  let i = 0
  while (i < skeleton.length) {
    const ch = skeleton[i]!
    if (isSkeletonWordStart(ch)) {
      let j = i + 1
      while (j < skeleton.length && isSkeletonWordChar(skeleton[j]!)) j += 1
      tokens.push({ kind: 'word', upper: skeleton.slice(i, j).toUpperCase(), depth })
      i = j
      continue
    }
    if (ch === '(') { tokens.push({ kind: 'open', upper: '(', depth }); depth += 1; i += 1; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); tokens.push({ kind: 'close', upper: ')', depth }); i += 1; continue }
    if (ch === ';') { tokens.push({ kind: 'semi', upper: ';', depth }); i += 1; continue }
    i += 1
  }
  return tokens
}

/**
 * Data-modifying statements that are the head of a `WITH` CTE body or of the primary statement.
 * A CTE body starts right after its `(`; the primary statement follows the last CTE's `)` (and any
 * SEARCH/CYCLE clause). This deliberately does not count `FOR UPDATE`, `ON CONFLICT DO UPDATE`,
 * `ON DUPLICATE KEY UPDATE` or `MERGE ... THEN UPDATE`: those keywords are not DML statements.
 */
function withDmlHeads(tokens: readonly SkeletonToken[]): number[] {
  const heads: number[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.kind !== 'word' || !DML_WORDS.has(token.upper)) continue
    const previous = tokens[i - 1]
    const atHead = previous?.kind === 'open' || previous?.kind === 'close'
      || !(previous?.kind === 'word' && DML_MODIFIER_WORDS.has(previous.upper))
    if (atHead) heads.push(i)
  }
  return heads
}

/** Whether the DML clause headed at `headIndex` has its own WHERE at the clause's nesting level. */
function clauseHasWhere(tokens: readonly SkeletonToken[], headIndex: number): boolean {
  const head = tokens[headIndex]
  if (head === undefined) return false
  for (let i = headIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.depth < head.depth) break
    if (token.depth !== head.depth) continue
    if (token.kind === 'semi') break
    if (token.kind === 'word' && token.upper === 'WHERE') return true
  }
  return false
}

function dmlCategory(profile: SqlAuthoringProfile, word: string): StatementCategory {
  return word === 'MERGE' ? 'update' : (profile.statementCategories[word] ?? 'unknown')
}

export function classifySql(profile: SqlAuthoringProfile, sql: string): SqlClassification {
  const keyword = firstKeyword(profile, sql)
  let category: StatementCategory = keyword === undefined ? 'unknown' : (profile.statementCategories[keyword] ?? 'unknown')
  let categories: readonly StatementCategory[] = [category]
  const skeleton = lexicalSkeleton(profile, sql)
  let noWhere = false
  if (keyword === 'WITH') {
    // A CTE is whatever its bodies do: check every data-modifying statement, not only the first.
    const tokens = skeletonTokens(skeleton)
    const heads = withDmlHeads(tokens)
    if (heads.length > 0) {
      const found: StatementCategory[] = []
      for (const headIndex of heads) {
        const mapped = dmlCategory(profile, tokens[headIndex]!.upper)
        if (!found.includes(mapped)) found.push(mapped)
        if ((mapped === 'update' || mapped === 'delete') && !clauseHasWhere(tokens, headIndex)) noWhere = true
      }
      category = found[0]!
      categories = found
    } else {
      // Keywords that are not separate DML statements (FOR UPDATE, ON CONFLICT DO UPDATE ...) keep
      // the previous single-category behaviour so locking reads and upserts do not change meaning.
      const dml = CTE_DML.exec(skeleton)?.[1]?.toUpperCase()
      if (dml !== undefined) {
        category = dmlCategory(profile, dml)
        categories = [category]
        noWhere = (category === 'update' || category === 'delete') && !/\bWHERE\b/i.test(skeleton)
      } else {
        category = 'read'
        categories = ['read']
      }
    }
  } else if (category === 'update' || category === 'delete') {
    // Judge WHERE on the DML's own clause: a WHERE in a subquery does not make an unfiltered UPDATE safe.
    const tokens = skeletonTokens(skeleton)
    const headIndex = tokens.findIndex((token) => token.kind === 'word' && token.upper === keyword)
    noWhere = headIndex < 0 ? !/\bWHERE\b/i.test(skeleton) : !clauseHasWhere(tokens, headIndex)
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
  return { category, categories, risk, noWhere }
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
    // WITH can contain several DML kinds; every one of them must be enabled by the policy.
    const categories = slice.categories ?? [slice.category]
    for (const category of categories) {
      const key = CATEGORY_POLICY[category]
      if (key === undefined || policy[key] !== true) return { allowed: false, deniedCategory: category, needsConfirmation: false, noWhere: false }
    }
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
