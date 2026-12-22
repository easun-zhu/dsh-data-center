/**
 * Pure SQL rules shared by manual execution, Agent tools and prepared approval: splitting,
 * lexical classification, read-only gates and AI policy. No product ids appear here; all lexical
 * facts come from the product's SqlAuthoringProfile.
 */
import type { SqlAuthoringProfile, StatementCategory } from '@dsh-data-center/driver-sdk/wire'
import type { AiPolicySettings, RiskLevel } from '../../shared/types.ts'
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
    const line = profile.lineComments.find((marker) => text.startsWith(marker, i))
    if (line !== undefined) { const end = text.indexOf('\n', i + line.length); i = end < 0 ? text.length : end + 1; continue }
    const block = profile.blockComments.find((candidate) => text.startsWith(candidate.start, i))
    if (block !== undefined) { const end = text.indexOf(block.end, i + block.start.length); i = end < 0 ? text.length : end + block.end.length; continue }
    break
  }
  return i
}

function firstKeyword(profile: SqlAuthoringProfile, sql: string): string | undefined {
  const start = skipLeading(profile, sql, 0)
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(start))
  return match?.[0].toUpperCase()
}

function commentEnd(profile: SqlAuthoringProfile, sql: string, from: number): number | undefined {
  const line = profile.lineComments.find((marker) => sql.startsWith(marker, from))
  if (line !== undefined) { const end = sql.indexOf('\n', from + line.length); return end < 0 ? sql.length : end }
  const block = profile.blockComments.find((candidate) => sql.startsWith(candidate.start, from))
  if (block !== undefined) { const end = sql.indexOf(block.end, from + block.start.length); return end < 0 ? sql.length : end + block.end.length }
  return undefined
}

/** Index just past the comment, string, identifier or dollar-quoted run that starts at `from`; `from` when none does. */
function skipToken(profile: SqlAuthoringProfile, sql: string, from: number): number {
  const comment = commentEnd(profile, sql, from)
  if (comment !== undefined) return comment
  const ch = sql[from]!
  if (ch === profile.stringQuote || ch === profile.identifierQuote) {
    const backslash = ch === profile.stringQuote && profile.stringEscape === 'backslash'
    let i = from + 1
    while (i < sql.length) {
      if (sql[i] === ch) {
        if (sql[i + 1] === ch) { i += 2; continue }
        return i + 1
      }
      if (backslash && sql[i] === '\\') { i += 2; continue }
      i += 1
    }
    return sql.length
  }
  if (profile.supportsDollarQuote && ch === '$') {
    const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(from))?.[0]
    if (tag !== undefined) { const end = sql.indexOf(tag, from + tag.length); return end < 0 ? sql.length : end + tag.length }
  }
  return from
}

/**
 * Keyword skeleton of one statement: comments and the bodies of string, quoted-identifier and
 * dollar-quoted literals become spaces (their delimiters stay); everything else is kept and the
 * length is preserved.
 * Risk regexes must run on this, never on the raw text, because the server lexer treats a comment as
 * whitespace and never looks inside a literal: a FOR followed by a comment then UPDATE locks; an
 * identifier split by a comment is two identifiers (not the ANALYZE modifier); `SELECT 'FOR UPDATE'`
 * is a plain read and `SET note = 'where'` has no WHERE clause.
 */
export function lexicalSkeleton(profile: SqlAuthoringProfile, sql: string): string {
  const chars: string[] = []
  let i = 0
  while (i < sql.length) {
    const stop = skipToken(profile, sql, i)
    if (stop === i) { chars.push(sql[i]!); i += 1; continue }
    const comment = commentEnd(profile, sql, i) !== undefined
    const closed = !comment && sql[stop - 1] === sql[i]
    const from = comment ? i : i + 1
    const to = closed ? stop - 1 : stop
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

export function classifySql(profile: SqlAuthoringProfile, sql: string): SqlClassification {
  const keyword = firstKeyword(profile, sql)
  const category = keyword === undefined ? 'unknown' : (profile.statementCategories[keyword] ?? 'unknown')
  const skeleton = lexicalSkeleton(profile, sql)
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

/** Splits on top-level statement separators while respecting strings, quoted identifiers and comments. */
export function splitSql(sql: string, profile: SqlAuthoringProfile): SqlSlice[] {
  const slices: SqlSlice[] = []
  let segmentStart = 0
  let i = 0
  const push = (from: number, to: number): void => {
    const raw = sql.slice(from, to)
    const leading = raw.search(/\S/)
    if (leading < 0) return
    const trailing = raw.replace(/\s+$/, '').length
    const text = raw.slice(leading, trailing)
    const start = from + leading
    const end = start + text.length
    const classified = classifySql(profile, text)
    slices.push({ sql: text, start, end, ...classified })
  }
  while (i < sql.length) {
    const atLineStart = i === 0 || sql[i - 1] === '\n' || sql[i - 1] === '\r'
    if (profile.batchSeparator !== undefined && atLineStart) {
      const newline = sql.indexOf('\n', i)
      const lineEnd = newline < 0 ? sql.length : newline
      if (sql.slice(i, lineEnd).trim().toUpperCase() === profile.batchSeparator.toUpperCase()) {
        push(segmentStart, i)
        i = newline < 0 ? sql.length : newline + 1
        segmentStart = i
        continue
      }
    }
    const skip = skipToken(profile, sql, i)
    if (skip !== i) { i = skip; continue }
    if (sql[i] === ';') {
      push(segmentStart, i)
      i += 1
      segmentStart = i
      continue
    }
    i += 1
  }
  push(segmentStart, sql.length)
  return slices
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
