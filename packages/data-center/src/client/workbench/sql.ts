/**
 * Client-side read-only SQL helpers. Statement boundaries and quoting facts come from the product's
 * SqlAuthoringProfile (never a product name); the Host still re-splits and gates every submitted text.
 */
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { SqlBoundaryError, splitSqlBoundaries } from '../../shared/sql-boundaries.ts'

export interface StatementRange {
  readonly start: number
  readonly end: number
  readonly sql: string
}

export interface Token { readonly kind: 'word' | 'string' | 'identifier' | 'comment' | 'ws' | 'symbol'; readonly text: string; readonly upper: string; readonly start: number; readonly end: number }

const LINE_BREAK = /\r\n|\r|\n/

/**
 * The one lexer behind statement boundaries and the formatter: whitespace runs, comments, quoted
 * strings / identifiers, dollar-quoted strings, words and single symbols, each with its span.
 */
export function lexTokens(sql: string, profile: SqlAuthoringProfile): Token[] {
  const out: Token[] = []
  const push = (kind: Token['kind'], start: number, end: number): void => {
    const text = sql.slice(start, end)
    out.push({ kind, text, upper: text.toUpperCase(), start, end })
  }
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    const start = i
    if (/\s/.test(ch)) {
      while (i < sql.length && /\s/.test(sql[i]!)) i += 1
      push('ws', start, i)
      continue
    }
    const line = profile.lineComments.find((marker) => sql.startsWith(marker, i))
    if (line !== undefined) {
      const end = sql.indexOf('\n', i + line.length)
      i = end < 0 ? sql.length : end
      push('comment', start, i)
      continue
    }
    const block = profile.blockComments.find((candidate) => sql.startsWith(candidate.start, i))
    if (block !== undefined) {
      const at = sql.indexOf(block.end, i + block.start.length)
      i = at < 0 ? sql.length : at + block.end.length
      push('comment', start, i)
      continue
    }
    if (ch === profile.stringQuote || ch === profile.identifierQuote) {
      const quote = ch
      i += 1
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue }
          i += 1
          break
        }
        if (profile.stringEscape === 'backslash' && sql[i] === '\\') { i += 2; continue }
        i += 1
      }
      push(quote === profile.stringQuote ? 'string' : 'identifier', start, i)
      continue
    }
    if (profile.supportsDollarQuote && ch === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0]
      if (tag !== undefined) {
        const end = sql.indexOf(tag, i + tag.length)
        i = end < 0 ? sql.length : end + tag.length
        push('string', start, i)
        continue
      }
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      i += 1
      while (i < sql.length && /[A-Za-z0-9_$#\u0080-\uffff]/.test(sql[i]!)) i += 1
      push('word', start, i)
      continue
    }
    i += 1
    push('symbol', start, i)
  }
  return out
}

/**
 * The Host splitter, shared verbatim (shared/sql-boundaries), so "current statement" selects exactly
 * what the Host will execute — blocks and routine bodies included. While the user is still typing an
 * unfinished literal the splitter refuses the text; the highlight then falls back to a plain `;` split
 * of the lexer's view, and the Host rejects the text when it is run.
 */
export function statementRanges(sql: string, profile: SqlAuthoringProfile): StatementRange[] {
  try { return splitSqlBoundaries(sql, profile) } catch (error) { if (!(error instanceof SqlBoundaryError)) throw error }
  const ranges: StatementRange[] = []
  let segmentStart = 0
  const push = (from: number, to: number): void => {
    const raw = sql.slice(from, to)
    const leading = raw.search(/\S/)
    if (leading < 0) return
    const text = raw.trimEnd()
    const start = from + leading
    ranges.push({ start, end: start + text.length, sql: text })
  }
  const separator = profile.batchSeparator?.toUpperCase()
  const tokens = lexTokens(sql, profile)
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'symbol' && token.text === ';') {
      push(segmentStart, token.start)
      segmentStart = token.end
      continue
    }
    if (separator === undefined || token.kind !== 'word' || token.upper !== separator) continue
    // A batch separator is a word alone on its line (only whitespace around it on that line).
    const lineStart = sql.lastIndexOf('\n', token.start - 1) + 1
    const lineBreak = LINE_BREAK.exec(sql.slice(token.end))
    const lineEnd = lineBreak === null ? sql.length : token.end + lineBreak.index
    if (sql.slice(lineStart, token.start).trim() !== '' || sql.slice(token.end, lineEnd).trim() !== '') continue
    push(segmentStart, token.start)
    segmentStart = Math.min(sql.length, lineEnd + (lineBreak?.[0].length ?? 0))
    while (index + 1 < tokens.length && tokens[index + 1]!.start < segmentStart) index += 1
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

/** The SQL a run / explain / AI quote uses: everything, or (with a profile) the caret's statement; without a profile only an explicit selection narrows it. */
export function sqlToRun(sql: string, selection: EditorSelection, profile: SqlAuthoringProfile | undefined, mode: 'current' | 'all' = 'current'): string {
  if (mode === 'all') return sql
  if (profile === undefined) return selection.to > selection.from ? sql.slice(selection.from, selection.to) : sql
  return resolveScope(sql, selection, profile).sql
}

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
  const pieces = lexTokens(sql, profile)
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
