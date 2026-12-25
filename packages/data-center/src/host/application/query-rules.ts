/**
 * Pure SQL policy shared by manual execution, Agent tools and prepared approval: lexical
 * classification, read-only gates and AI policy. Splitting and lexical scanning come from the
 * Driver SDK's product-neutral scanner; every lexical fact — which reads lock, which reads write,
 * which statements end a transaction — comes from the product's SqlAuthoringProfile. Permission
 * decisions stay here; product vocabulary never appears.
 */
import type { EffectiveCapabilities, SqlAuthoringProfile, StatementCategory } from '@dsh-data-center/driver-sdk/wire'
import type { AiPolicySettings, RiskLevel } from '../../shared/types.ts'
import { SqlBoundaryError, scanComment, scanExecutableComment, scanQQuote, scanLexicalRun, splitSqlBoundaries } from '@dsh-data-center/driver-sdk/sql'
import { expandExecutableComments, implicitCommitFromProfile, leadingKeyword, leadingStatement, transactionEffect, withSqlLexicalOverrides } from '@dsh-data-center/driver-sdk/runtime'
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
  /** See {@link SqlClassification.endsTransaction}. */
  readonly endsTransaction: boolean
}

/**
 * Profile patterns compiled once per source text. `validateManifest` refuses a pattern that does
 * not compile before a driver registers; a bad one that still gets here is skipped, never thrown.
 */
const patternCache = new Map<string, RegExp | undefined>()

/**
 * The profile a safety gate may use for a target. A backslash-escaped product whose live probe
 * could not determine the session escaping is not guessed: the caller must refuse rather than
 * accept SQL under the wrong lexical rules. Other products use their static profile until a driver
 * exposes a richer live authoring value (which ExecutionSupervisor rechecks under the lease).
 */
export function sqlAuthoringForCapabilities(profile: SqlAuthoringProfile, facts: EffectiveCapabilities['facts'] | undefined): SqlAuthoringProfile {
  if (profile.stringEscape !== 'backslash') return profile
  if (facts?.stringEscapes === 'standard') return withSqlLexicalOverrides(profile, { stringEscape: 'standard' })
  if (facts?.stringEscapes === 'backslash') return profile
  throw new DomainError('database/bad-request', 'The session SQL escaping mode could not be determined; reconnect and retry before sending session-dependent SQL.')
}
function compiledPattern(pattern: string): RegExp | undefined {
  let compiled = patternCache.get(pattern)
  if (compiled === undefined && !patternCache.has(pattern)) {
    try { compiled = new RegExp(pattern, 'i') } catch { compiled = undefined }
    patternCache.set(pattern, compiled)
  }
  return compiled
}

/** True when any of the profile's patterns (case-insensitive, against the skeleton) matches. */
function matchesAnyPattern(patterns: readonly string[], skeleton: string): boolean {
  for (const pattern of patterns) {
    const regex = compiledPattern(pattern)
    if (regex !== undefined && regex.test(skeleton)) return true
  }
  return false
}

function firstKeyword(profile: SqlAuthoringProfile, sql: string): string | undefined {
  // A leading executable comment may be the statement itself (`/*! DROP ... */`) or only a
  // modifier/hint before it (`/*! FOR UPDATE */ SELECT ...`). Prefer the SDK's executable-aware
  // keyword when it names a statement category; otherwise skip the framing and find the following
  // real statement keyword, leaving an inline FOR UPDATE to the risk skeleton.
  const executableAware = leadingKeyword(sql, profile, { skipParentheses: true })
  if (executableAware !== undefined && profile.statementCategories[executableAware] !== undefined) return executableAware
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    if (/\s/.test(ch) || ch === '(') { i += 1; continue }
    const comment = scanComment(profile, sql, i)
    if (comment !== undefined) { i = comment.end; continue }
    break
  }
  return /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i))?.[0].toUpperCase() ?? executableAware
}

/**
 * Keyword skeleton of one statement: comments and the bodies of string, quoted-identifier,
 * dollar-quoted and q-quoted literals become spaces (delimiters of the first three stay); everything
 * else is kept and the length is preserved.
 * Risk regexes must run on this, never on the raw text, because the server lexer treats a comment as
 * whitespace and never looks inside a literal: a FOR followed by a comment then UPDATE locks; an
 * identifier split by a comment is two identifiers (not the ANALYZE modifier); `SELECT 'FOR UPDATE'`
 * is a plain read and `SET note = 'where'` has no WHERE clause.
 *
 * An executable comment (one opened by a profile `executableComments` marker, such as `/*!`) is the
 * one comment the server does run: its body enters the skeleton as code, so a lock spelled inside it
 * is seen. Only the markers and an optional version number after the opener are blanked.
 */
export function lexicalSkeleton(profile: SqlAuthoringProfile, sql: string): string {
  const chars: string[] = []
  let i = 0
  while (i < sql.length) {
    const executable = profile.executableComments.length === 0 ? undefined : scanExecutableComment(profile, sql, i)
    if (executable !== undefined) {
      const stop = Math.min(executable.end, sql.length)
      const version = /^\d{5,6}/.exec(sql.slice(executable.body[0], Math.min(executable.body[1], executable.body[0] + 6)))
      const codeFrom = executable.body[0] + (version?.[0].length ?? 0)
      for (let k = i; k < stop; k += 1) chars.push(k >= codeFrom && k < executable.body[1] ? sql[k]! : sql[k] === '\n' ? '\n' : ' ')
      i = stop
      continue
    }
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
  /**
   * A successful execution ends an open transaction: explicit control (`COMMIT`, `ROLLBACK`,
   * `SET autocommit = 1`) or a leading keyword of the profile's `implicitCommitKeywords` (DDL on
   * products that commit implicitly). Known before execution, so the Client can say so up front;
   * the Host still trusts only the driver's transaction status afterwards.
   */
  readonly endsTransaction: boolean
}

const DML_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE'])
/** Words that make a following DML word part of another clause, not a data-modifying statement. */
interface SkeletonToken {
  readonly kind: 'word' | 'open' | 'close' | 'semi' | 'comma'
  readonly upper: string
  readonly depth: number
}

function isSkeletonWordStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_'
}

function isSkeletonWordChar(ch: string): boolean {
  return isSkeletonWordStart(ch) || (ch >= '0' && ch <= '9') || ch === '$'
}

/**
 * Structural tokens of the original SQL: words, parentheses and semicolons with their nesting depth.
 * Lexical runs (comments, strings, quoted/dollar/q-quoted text) become a neutral placeholder word so a
 * quoted identifier or a literal can neither be mistaken for a keyword nor hide a CTE's name/body.
 */
function structureTokens(profile: SqlAuthoringProfile, sql: string): SkeletonToken[] {
  // Keep offsets identical but expose executable-comment bodies as the code the server runs.
  const lexicalSql = expandExecutableComments(profile, sql)
  const tokens: SkeletonToken[] = []
  let depth = 0
  let i = 0
  while (i < lexicalSql.length) {
    const scan = scanLexicalRun(profile, lexicalSql, i)
    if (scan !== undefined) {
      tokens.push({ kind: 'word', upper: '\u0000', depth })
      i = Math.max(scan.end, i + 1)
      continue
    }
    const ch = lexicalSql[i]!
    if (isSkeletonWordStart(ch)) {
      let j = i + 1
      while (j < lexicalSql.length && isSkeletonWordChar(lexicalSql[j]!)) j += 1
      tokens.push({ kind: 'word', upper: lexicalSql.slice(i, j).toUpperCase(), depth })
      i = j
      continue
    }
    if (ch === '(') { tokens.push({ kind: 'open', upper: '(', depth }); depth += 1; i += 1; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); tokens.push({ kind: 'close', upper: ')', depth }); i += 1; continue }
    if (ch === ';') { tokens.push({ kind: 'semi', upper: ';', depth }); i += 1; continue }
    if (ch === ',') { tokens.push({ kind: 'comma', upper: ',', depth }); i += 1; continue }
    i += 1
  }
  return tokens
}

/** Index of the `)` closing the `(` at `open` (same depth), or -1. */
function closeOf(tokens: readonly SkeletonToken[], open: number): number {
  const depth = tokens[open]?.depth
  for (let i = open + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.kind === 'close' && token.depth === depth) return i
  }
  return -1
}

/**
 * Data-modifying statements that are the head of a `WITH` CTE body or of the primary statement.
 * Grammar, not keyword presence, decides a head: the CTE list is walked structurally (name, optional
 * column list, `AS [NOT] MATERIALIZED (body)`, optional SEARCH/CYCLE), then the primary statement
 * follows the last CTE. A column named `merge` or an upsert's `ON CONFLICT DO UPDATE` is therefore
 * not a DML statement, while `... USING key DELETE FROM ...` still is.
 */
function withDmlHeads(tokens: readonly SkeletonToken[]): number[] {
  const heads: number[] = []
  const statement = (start: number, end: number): void => {
    const first = tokens[start]
    if (first === undefined || start >= end) return
    if (first.kind === 'open') {
      // A parenthesised body: its interior is another statement.
      const close = closeOf(tokens, start)
      if (close > start) statement(start + 1, Math.min(close, end))
      return
    }
    if (first.kind !== 'word') return
    if (first.upper !== 'WITH') {
      if (DML_WORDS.has(first.upper)) heads.push(start)
      return
    }
    const base = first.depth
    let i = start + 1
    if (tokens[i]?.kind === 'word' && tokens[i]!.depth === base && tokens[i]!.upper === 'RECURSIVE') i += 1
    while (i < end) {
      if (tokens[i]?.kind !== 'word' || tokens[i]!.depth !== base) break
      i += 1
      if (tokens[i]?.kind === 'open' && tokens[i]!.depth === base) {
        const close = closeOf(tokens, i)
        if (close < 0) break
        i = close + 1
      }
      if (tokens[i]?.kind !== 'word' || tokens[i]!.upper !== 'AS' || tokens[i]!.depth !== base) break
      i += 1
      if (tokens[i]?.kind === 'word' && tokens[i]!.depth === base && tokens[i]!.upper === 'NOT' && tokens[i + 1]?.upper === 'MATERIALIZED') i += 2
      else if (tokens[i]?.kind === 'word' && tokens[i]!.depth === base && tokens[i]!.upper === 'MATERIALIZED') i += 1
      if (tokens[i]?.kind !== 'open' || tokens[i]!.depth !== base) break
      const close = closeOf(tokens, i)
      if (close < 0) break
      statement(i + 1, close)
      i = close + 1
      // SEARCH / CYCLE clauses may sit between a CTE body and the next comma or the main statement.
      while (i < end) {
        const token = tokens[i]!
        if (token.depth === base) {
          if (token.kind === 'semi' || token.kind === 'close') break
          if (token.kind === 'comma') break
          if (token.kind === 'word' && (DML_WORDS.has(token.upper) || token.upper === 'SELECT' || token.upper === 'VALUES' || token.upper === 'TABLE')) break
        }
        i += 1
      }
      if (i >= end || tokens[i]!.kind === 'semi' || tokens[i]!.kind === 'close') break
      if (tokens[i]!.depth === base && tokens[i]!.kind === 'comma') { i += 1; continue }
      break
    }
    // The primary statement follows the CTE list at the WITH's own depth.
    for (let j = i; j < end; j += 1) {
      const token = tokens[j]!
      if (token.depth !== base) continue
      if (token.kind === 'semi' || token.kind === 'close' || token.kind === 'open') break
      if (token.kind === 'word' && DML_WORDS.has(token.upper)) { heads.push(j); break }
      if (token.kind === 'word' && (token.upper === 'SELECT' || token.upper === 'VALUES' || token.upper === 'TABLE')) break
    }
  }
  statement(0, tokens.length)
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
  const tokens = keyword === 'WITH' || category === 'update' || category === 'delete' ? structureTokens(profile, sql) : undefined
  if (keyword === 'WITH') {
    // A CTE is whatever its bodies do: check every data-modifying statement, not only the first.
    const heads = withDmlHeads(tokens!)
    if (heads.length > 0) {
      const found: StatementCategory[] = []
      for (const headIndex of heads) {
        const mapped = dmlCategory(profile, tokens![headIndex]!.upper)
        if (!found.includes(mapped)) found.push(mapped)
        if ((mapped === 'update' || mapped === 'delete') && !clauseHasWhere(tokens!, headIndex)) noWhere = true
      }
      category = found[0]!
      categories = found
    } else {
      category = 'read'
      categories = ['read']
    }
  } else if (category === 'update' || category === 'delete') {
    // Judge WHERE on the DML's own clause: a WHERE in a subquery does not make an unfiltered UPDATE safe.
    const headIndex = tokens!.findIndex((token) => token.kind === 'word' && token.upper === keyword)
    noWhere = headIndex < 0 ? !/\bWHERE\b/i.test(skeleton) : !clauseHasWhere(tokens!, headIndex)
  }
  let risk: RiskLevel
  switch (category) {
    case 'read': risk = 'read'; break
    // The profile's own category for a statement that locks what it reads: a write risk, so read-only
    // targets and the AI read tool refuse it exactly like DML.
    case 'read-lock': risk = 'write'; break
    case 'insert': case 'update': case 'delete': case 'create': case 'alter': risk = 'write'; break
    case 'drop': case 'grant': risk = 'danger'; break
    case 'call': case 'maintain': case 'transaction': risk = 'maintain'; break
    // EXPLAIN ANALYZE / ANALYSE executes the statement; PostgreSQL accepts both spellings and no
    // lexical classifier knows every executing modifier, so only a provably plain EXPLAIN is a read.
    case 'explain': risk = /\bANALY[zs]E\b/i.test(skeleton) ? 'write' : 'read'; break
    case 'unknown': default: risk = 'unknown'
  }
  // Which reads lock rows and which reads write is product vocabulary (`FOR KEY SHARE`, `INTO OUTFILE`,
  // `INTO TEMP`…): the profile's patterns decide, matched against the keyword skeleton.
  if (category === 'read' && (matchesAnyPattern(profile.lockingReadPatterns, skeleton) || matchesAnyPattern(profile.writingReadPatterns, skeleton))) risk = 'write'
  const endsTransaction = transactionEffect(sql, {
    keyword: (text) => leadingKeyword(text, profile),
    statement: (text) => leadingStatement(text, profile),
    implicitCommit: implicitCommitFromProfile(profile),
  }) === 'end'
  return { category, categories, risk, noWhere, endsTransaction }
}

/**
 * Splits on top-level statement separators while respecting strings, quoted identifiers, comments,
 * dollar quotes, Oracle q-quotes and parentheses; blocks and routine bodies are one piece (see
 * the SDK's SQL scanner). Text whose boundaries cannot be known is rejected, never split at a guess.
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

// `read-lock` deliberately has no switch: an agent is never authorised to run a statement whose
// purpose is to lock, whatever the other write switches say.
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
