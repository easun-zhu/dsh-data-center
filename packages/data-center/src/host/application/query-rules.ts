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

export function classifySql(profile: SqlAuthoringProfile, sql: string): { category: StatementCategory; risk: RiskLevel } {
  const keyword = firstKeyword(profile, sql)
  const category = keyword === undefined ? 'unknown' : (profile.statementCategories[keyword] ?? 'unknown')
  let risk: RiskLevel
  switch (category) {
    case 'read': risk = 'read'; break
    case 'insert': case 'update': case 'delete': case 'create': case 'alter': risk = 'write'; break
    case 'drop': case 'grant': risk = 'danger'; break
    case 'call': case 'maintain': case 'transaction': risk = 'maintain'; break
    case 'explain': risk = /\bANALYZE\b/i.test(sql) ? 'write' : 'read'; break
    case 'unknown': default: risk = 'unknown'
  }
  if (category === 'read' && /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b|\bFOR\s+SHARE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b|\bINTO\s+(?:TEMP(?:ORARY)?\s+)?[A-Za-z_"`[]/i.test(sql)) risk = 'write'
  return { category, risk }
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
    const ch = sql[i]!
    const line = profile.lineComments.find((marker) => sql.startsWith(marker, i))
    if (line !== undefined) {
      const end = sql.indexOf('\n', i + line.length)
      i = end < 0 ? sql.length : end + 1
      continue
    }
    const block = profile.blockComments.find((candidate) => sql.startsWith(candidate.start, i))
    if (block !== undefined) {
      const end = sql.indexOf(block.end, i + block.start.length)
      i = end < 0 ? sql.length : end + block.end.length
      continue
    }
    if (ch === profile.stringQuote) {
      i += 1
      while (i < sql.length) {
        if (sql[i] === profile.stringQuote) {
          if (sql[i + 1] === profile.stringQuote) { i += 2; continue }
          i += 1; break
        }
        if (profile.stringEscape === 'backslash' && sql[i] === '\\') { i += 2; continue }
        i += 1
      }
      continue
    }
    if (ch === profile.identifierQuote) {
      i += 1
      while (i < sql.length) {
        if (sql[i] === profile.identifierQuote) {
          if (sql[i + 1] === profile.identifierQuote) { i += 2; continue }
          i += 1; break
        }
        i += 1
      }
      continue
    }
    if (profile.supportsDollarQuote && ch === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0]
      if (tag !== undefined) {
        const end = sql.indexOf(tag, i + tag.length)
        i = end < 0 ? sql.length : end + tag.length
        continue
      }
    }
    if (ch === ';') {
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
    if (slice.category === 'update' || slice.category === 'delete') {
      if (!/\bWHERE\b/i.test(slice.sql)) noWhere = true
      if (policy.confirmNoWhere && noWhere) needsConfirmation = true
    }
    if (policy.confirmBeforeRun) needsConfirmation = true
  }
  return { allowed: true, needsConfirmation, noWhere }
}

export function summarizeSql(sql: string, max = 180): string {
  const compact = sql.replace(/\s+/g, ' ').trim()
  return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`
}
