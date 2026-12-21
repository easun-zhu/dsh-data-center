/**
 * Client-side read-only SQL helpers. Statement boundaries and quoting facts come from the product's
 * SqlAuthoringProfile (never a product name); the Host still re-splits and gates every submitted text.
 */
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'

export interface StatementRange {
  readonly start: number
  readonly end: number
  readonly sql: string
}

/** Mirrors the v2 Host splitter so "current statement" selects exactly what the user sees. */
export function statementRanges(sql: string, profile: SqlAuthoringProfile): StatementRange[] {
  const ranges: StatementRange[] = []
  let segmentStart = 0
  let i = 0
  const push = (from: number, to: number): void => {
    const raw = sql.slice(from, to)
    const leading = raw.search(/\S/)
    if (leading < 0) return
    const text = raw.trimEnd()
    const start = from + leading
    ranges.push({ start, end: start + text.length, sql: text })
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
          i += 1
          break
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
          i += 1
          break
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
  return ranges
}

/** The statement at the caret; its whole last line belongs to it, as in the legacy editor. */
export function statementAtCaret(sql: string, ranges: readonly StatementRange[], caret: number): number {
  let following = -1
  let preceding = -1
  for (let index = 0; index < ranges.length; index += 1) {
    const { start, end } = ranges[index]!
    const next = ranges[index + 1]
    const newline = sql.indexOf('\n', end)
    const owned = newline < 0 ? sql.length : newline
    if (caret >= start && caret <= owned && (next === undefined || caret < next.start)) return index
    if (start > caret) {
      if (following < 0) following = index
      break
    }
    preceding = index
  }
  return following >= 0 ? following : preceding
}

export interface EditorSelection { readonly from: number; readonly to: number }

/** Selection first, else the caret's statement, else (no statement) the whole script. */
export function resolveScope(sql: string, selection: EditorSelection, profile: SqlAuthoringProfile): { readonly mode: 'selection' | 'current' | 'all'; readonly sql: string; readonly index: number } {
  const from = Math.max(0, Math.min(sql.length, selection.from))
  const to = Math.max(from, Math.min(sql.length, selection.to))
  if (to > from) return { mode: 'selection', sql: sql.slice(from, to), index: -1 }
  const ranges = statementRanges(sql, profile)
  const index = statementAtCaret(sql, ranges, from)
  const current = index >= 0 ? ranges[index] : undefined
  return current === undefined ? { mode: 'all', sql, index: -1 } : { mode: 'current', sql: current.sql, index }
}

interface Token { readonly kind: 'word' | 'string' | 'identifier' | 'comment' | 'ws' | 'symbol'; readonly text: string; readonly upper: string }

function tokens(sql: string, profile: SqlAuthoringProfile): Token[] {
  const out: Token[] = []
  const push = (kind: Token['kind'], text: string): void => { out.push({ kind, text, upper: text.toUpperCase() }) }
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    if (/\s/.test(ch)) {
      const start = i
      while (i < sql.length && /\s/.test(sql[i]!)) i += 1
      push('ws', sql.slice(start, i))
      continue
    }
    const line = profile.lineComments.find((marker) => sql.startsWith(marker, i))
    if (line !== undefined) {
      const end = sql.indexOf('\n', i + line.length)
      const next = end < 0 ? sql.length : end
      push('comment', sql.slice(i, next))
      i = next
      continue
    }
    const block = profile.blockComments.find((candidate) => sql.startsWith(candidate.start, i))
    if (block !== undefined) {
      const at = sql.indexOf(block.end, i + block.start.length)
      const end = at < 0 ? sql.length : at + block.end.length
      push('comment', sql.slice(i, end))
      i = end
      continue
    }
    if (ch === profile.stringQuote) {
      const start = i
      i += 1
      while (i < sql.length) {
        if (sql[i] === profile.stringQuote) {
          if (sql[i + 1] === profile.stringQuote) { i += 2; continue }
          i += 1
          break
        }
        if (profile.stringEscape === 'backslash' && sql[i] === '\\') { i += 2; continue }
        i += 1
      }
      push('string', sql.slice(start, i))
      continue
    }
    if (ch === profile.identifierQuote) {
      const start = i
      i += 1
      while (i < sql.length) {
        if (sql[i] === profile.identifierQuote) {
          if (sql[i + 1] === profile.identifierQuote) { i += 2; continue }
          i += 1
          break
        }
        i += 1
      }
      push('identifier', sql.slice(start, i))
      continue
    }
    if (profile.supportsDollarQuote && ch === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0]
      if (tag !== undefined) {
        const start = i
        const end = sql.indexOf(tag, i + tag.length)
        i = end < 0 ? sql.length : end + tag.length
        push('string', sql.slice(start, i))
        continue
      }
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      const start = i
      i += 1
      while (i < sql.length && /[A-Za-z0-9_$#\u0080-\uffff]/.test(sql[i]!)) i += 1
      push('word', sql.slice(start, i))
      continue
    }
    i += 1
    push('symbol', ch)
  }
  return out
}

const CLAUSE_WORDS = new Set(['SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'VALUES', 'SET', 'RETURNING', 'UNION', 'EXCEPT', 'INTERSECT', 'JOIN', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'MERGE', 'WITH', 'WINDOW', 'QUALIFY'])

/**
 * Conservative formatter for the restored plain-textarea editor. It re-cases only words the product's
 * authoring profile declares as keywords, collapses outside-literal whitespace, breaks top-level clauses
 * and indents nested lines. It never invents a token boundary: if there was no whitespace around numbers
 * or operators, none is added; quoted text and comments are emitted verbatim.
 */
export function formatSqlText(sql: string, profile: SqlAuthoringProfile, options: { readonly keywordCase?: 'upper' | 'lower' | 'preserve'; readonly indent?: 2 | 4 | 'tab' } = {}): string {
  const keywordCase = options.keywordCase ?? 'upper'
  const indentUnit = options.indent === 'tab' ? '\t' : ' '.repeat(options.indent ?? 2)
  const keywords = new Set(profile.keywords.map((word) => word.toUpperCase()))
  const pieces = tokens(sql, profile)
  let out = ''
  let depth = 0
  let pendingSpace = false
  let pendingNewline = false
  let afterSemicolon = false
  let previous: Token | undefined
  const isLineComment = (token: Token): boolean => token.kind === 'comment' && profile.lineComments.some((marker) => token.text.startsWith(marker))
  for (const token of pieces) {
    if (token.kind === 'ws') {
      pendingSpace = true
      if (previous !== undefined && isLineComment(previous)) pendingNewline = true
      continue
    }
    const text = token.kind === 'word' && keywords.has(token.upper) && keywordCase !== 'preserve'
      ? (keywordCase === 'upper' ? token.upper : token.text.toLowerCase())
      : token.text
    const closing = token.kind === 'symbol' && (token.text === ')' || token.text === ',' || token.text === ';' || token.text === '.')
    const needsBreak = out !== '' && token.kind === 'word' && CLAUSE_WORDS.has(token.upper) && pendingSpace
    const afterTerminator = out !== '' && afterSemicolon && token.text !== ';'
    if (pendingNewline || needsBreak || afterTerminator) {
      out = out.replace(/[ \t]+$/, '')
      if (out !== '') out += `\n${indentUnit.repeat(depth)}`
      pendingSpace = false
    } else if (pendingSpace && !closing && out !== '') {
      out += ' '
    }
    out += text
    pendingSpace = false; pendingNewline = false
    if (token.text === '(') depth += 1
    if (token.text === ')') depth = Math.max(0, depth - 1)
    afterSemicolon = depth === 0 && token.text === ';'
    previous = token
  }
  return out.trim()
}

/** A follow-up SELECT for "view data" uses only authoring facts (quote character and namespace path). */
export function previewSelect(profile: SqlAuthoringProfile, namespace: readonly string[], name: string): string {
  const quote = (identifier: string): string => `${profile.identifierQuote}${identifier.split(profile.identifierQuote).join(profile.identifierQuote + profile.identifierQuote)}${profile.identifierQuote}`
  const path = [...namespace, name].map(quote).join('.')
  return `SELECT * FROM ${path};`
}
