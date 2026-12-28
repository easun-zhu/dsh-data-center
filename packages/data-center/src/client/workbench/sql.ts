/**
 * Client-side read-only SQL helpers. Statement boundaries and quoting facts come from the product's
 * SqlAuthoringProfile (never a product name); the Host still re-splits and gates every submitted text.
 */
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { SqlBoundaryError, splitSqlBoundaries } from '@dsh-data-center/driver-sdk/sql'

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
      const close = quote === '[' ? ']' : quote
      i += 1
      while (i < sql.length) {
        if (sql[i] === close) {
          if (sql[i + 1] === close) { i += 2; continue }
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
 * The Host splitter, shared verbatim through the Driver SDK's SQL scanner, so "current statement" selects exactly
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
  const separator = profile.batchTerminator === '' ? undefined : profile.batchTerminator.toUpperCase()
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

/* ------------------------------- formatter -------------------------------- */

export type KeywordCase = 'upper' | 'lower' | 'preserve'
export type IndentStyle = 2 | 4 | 'tab'
export interface FormatSqlOptions { readonly keywordCase?: KeywordCase; readonly indent?: IndentStyle; readonly lineLength?: number }

/** The token the printer sees: the lexer's token plus parenthesis depth and the number/semicolon kinds it needs. */
interface FormatToken { readonly kind: 'word' | 'string' | 'identifier' | 'comment' | 'semicolon' | 'number' | 'symbol'; readonly text: string; readonly upper: string; readonly start: number; readonly end: number; readonly depth: number }

/** Words whose case follows the keyword setting (the product's own list plus the standard core). */
const CORE_KEYWORDS: ReadonlySet<string> = new Set((
  'SELECT FROM WHERE AND OR NOT NULL IS IN LIKE ILIKE SIMILAR TO BETWEEN EXISTS AS ON JOIN INNER LEFT RIGHT FULL OUTER CROSS NATURAL ' +
  'UNION ALL DISTINCT EXCEPT INTERSECT GROUP BY HAVING ORDER ASC DESC LIMIT OFFSET FETCH FIRST NEXT ROWS ONLY WITH RECURSIVE ' +
  'INSERT INTO VALUES UPDATE SET DELETE CREATE ALTER DROP TABLE VIEW INDEX SEQUENCE TRIGGER PROCEDURE FUNCTION PACKAGE TYPE EVENT ' +
  'PRIMARY KEY FOREIGN REFERENCES UNIQUE DEFAULT CHECK CONSTRAINT CASCADE RESTRICT NO ACTION IMMEDIATE DEFERRED ' +
  'CASE WHEN THEN ELSE END RETURNING MERGE USING MATCHED IF IGNORE REPLACE TEMP TEMPORARY DATABASE SCHEMA GRANT REVOKE ' +
  'COMMIT ROLLBACK BEGIN DECLARE SAVEPOINT TRANSACTION ISOLATION LEVEL READ WRITE EXPLAIN ANALYZE VERBOSE FORMAT PLAN ' +
  'FOR UPDATE SHARE NOWAIT LOCK MODE WAIT OVER PARTITION WINDOW QUALIFY CONNECT START PRIOR SIBLINGS NULLS ' +
  'AUTO_INCREMENT ENGINE UNSIGNED AUTOINCREMENT PRAGMA GLOB REGEXP RLIKE DUPLICATE CONFLICT DO NOTHING EXCLUDED ' +
  'INTERVAL TO CURRENT_TIMESTAMP CURRENT_DATE CURRENT_TIME COLLATE COMMENT VISIBLE INVISIBLE DEFINER SQL SECURITY LANGUAGE BODY RETURN CALL EXECUTE EXEC ' +
  'RANGE ROWS GROUPS UNBOUNDED PRECEDING FOLLOWING CURRENT ROW EXCLUDE TIES OTHERS TABLESPACE STORAGE GENERATED ALWAYS IDENTITY PERSISTENT VIRTUAL ROW VERSIONING SYSTEM VERSIONED ROWNUM'
).split(' ').filter((word) => word !== ''))

/** Function names: they follow the keyword case and keep their parenthesis glued (`count(*)` → `COUNT(*)`). */
const FUNCTIONS: ReadonlySet<string> = new Set((
  'COUNT SUM AVG MIN MAX COALESCE NULLIF CAST EXTRACT SUBSTRING SUBSTR TRIM LENGTH ABS ROUND FLOOR CEIL CEILING MOD NOW ' +
  'CONCAT IFNULL ISNULL NVL TO_CHAR TO_DATE DATE_TRUNC DATE_PART'
).split(' ').filter((word) => word !== ''))

/** Clause heads: two-word ones consume both words. */
const CLAUSE_HEADS: ReadonlySet<string> = new Set(['SELECT', 'FROM', 'WHERE', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'VALUES', 'SET', 'RETURNING', 'WITH', 'UNION', 'EXCEPT', 'INTERSECT', 'MERGE', 'WHEN', 'START', 'CONNECT', 'WINDOW', 'QUALIFY', 'ORDER', 'GROUP', 'INSERT', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'UPDATE', 'FOR', 'INTO'])
/** Clause heads that introduce a list: their items start on the next line, indented one step. */
const LIST_HEADS: ReadonlySet<string> = new Set(['SELECT', 'GROUP', 'ORDER', 'SET'])
const JOIN_PREFIXES: ReadonlySet<string> = new Set(['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER'])
/** Words after which a word names a table (or another object), so a following `(` is a column list, not a call. */
const OBJECT_POSITION_WORDS: ReadonlySet<string> = new Set(['INTO', 'UPDATE', 'TABLE', 'VIEW', 'FROM', 'JOIN', 'EXPLAIN', 'TRIGGER', 'PROCEDURE', 'FUNCTION', 'DATABASE', 'SCHEMA', 'INDEX', 'SEQUENCE'])

/** Numeric literals (bases, underscores, fractions and exponents) that the shared lexer splits into pieces. */
const NUMERIC_LITERAL = /^(?:0[xX][0-9A-Fa-f_]*[0-9A-Fa-f][0-9A-Fa-f_]*|0[bB][01_]*[01][01_]*|0[oO][0-7_]*[0-7][0-7_]*|(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9][0-9_]*)?)(?:[uUlLfFdD]+)?/

/**
 * Tokens for the printer: the shared lexer's tokens with whitespace removed, adjacent numeric pieces
 * merged into one `number`, adjacent symbol tokens merged into one operator, and parenthesis depth.
 */
function formatterTokens(sql: string, profile: SqlAuthoringProfile): FormatToken[] {
  const raw = lexTokens(sql, profile).filter((token) => token.kind !== 'ws')
  const merged: FormatToken[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const token = raw[index]!
    const next = raw[index + 1]
    const startsNumber = token.kind === 'symbol' && (/[0-9]/.test(token.text) || (token.text === '.' && next !== undefined && next.start === token.end && /[0-9]/.test(next.text)))
    if (startsNumber) {
      // The shared lexer emits single-symbol digits, so join every adjacent piece of the literal
      // (`0xFF`, `0b1010`, `1e10`, `1e-5`, `1.5`, `1_000`, `.5`) before the printer sees it.
      const literal = NUMERIC_LITERAL.exec(sql.slice(token.start))?.[0] ?? token.text
      const literalEnd = token.start + literal.length
      let end = token.end
      let cursor = index + 1
      while (cursor < raw.length) {
        const part = raw[cursor]!
        if (part.start !== end || part.end > literalEnd) break
        end = part.end; cursor += 1
      }
      const text = sql.slice(token.start, end)
      merged.push({ kind: 'number', text, upper: text.toUpperCase(), start: token.start, end, depth: 0 })
      index = cursor - 1
      continue
    }
    merged.push({ kind: token.kind === 'symbol' && token.text === ';' ? 'semicolon' : token.kind as FormatToken['kind'], text: token.text, upper: token.upper, start: token.start, end: token.end, depth: 0 })
  }
  // Adjacent symbol characters form one operator (`<=`, `::`, `||`, `->`).
  const operators: FormatToken[] = []
  for (const token of merged) {
    const previous = operators[operators.length - 1]
    if (previous !== undefined && previous.kind === 'symbol' && token.kind === 'symbol' && previous.end === token.start && !'(),;.'.includes(previous.text) && !'(),;.'.includes(token.text)) {
      operators[operators.length - 1] = { ...previous, text: previous.text + token.text, upper: previous.upper + token.upper, end: token.end }
    } else operators.push(token)
  }
  let depth = 0
  return operators.map((token) => {
    if (token.text === '(') { depth += 1; return { ...token, depth } }
    if (token.text === ')') { const at = depth; depth = Math.max(0, depth - 1); return { ...token, depth: at } }
    return { ...token, depth }
  })
}

function isLineComment(token: FormatToken, profile: SqlAuthoringProfile): boolean {
  return token.kind === 'comment' && profile.lineComments.some((marker) => token.text.startsWith(marker))
}

/** Words a clause is made of, starting at `at` (depth checked by the caller): `GROUP BY`, `INSERT INTO`, `LEFT OUTER JOIN` … */
function clauseLength(tokens: readonly FormatToken[], at: number): number {
  const word = tokens[at]!.upper
  const next = tokens[at + 1]?.upper
  if ((word === 'GROUP' || word === 'ORDER') && next === 'BY') return 2
  if (word === 'INSERT' && next === 'INTO') return 2
  if (word === 'DELETE' && next === 'FROM') return 2
  if (word === 'UNION' && (next === 'ALL' || next === 'DISTINCT')) return 2
  if (word === 'CREATE' || word === 'ALTER' || word === 'DROP') {
    let length = 1
    let index = at + 1
    while (tokens[index] !== undefined && tokens[index]!.kind === 'word' && (tokens[index]!.upper === 'OR' || tokens[index]!.upper === 'REPLACE' || tokens[index]!.upper === 'TEMP' || tokens[index]!.upper === 'TEMPORARY' || tokens[index]!.upper === 'UNIQUE' || tokens[index]!.upper === 'GLOBAL' || tokens[index]!.upper === 'LOCAL')) { length += 1; index += 1 }
    if (tokens[index]?.kind === 'word') length += 1
    return length
  }
  if (JOIN_PREFIXES.has(word)) {
    let length = 1
    let index = at + 1
    while (tokens[index] !== undefined && tokens[index]!.kind === 'word' && JOIN_PREFIXES.has(tokens[index]!.upper)) { length += 1; index += 1 }
    return tokens[index]?.upper === 'JOIN' ? length + 1 : 0
  }
  return CLAUSE_HEADS.has(word) ? 1 : 0
}

function caseOf(token: FormatToken, keywordCase: KeywordCase, keywords: ReadonlySet<string>): string {
  if (token.kind === 'semicolon') return ';'
  if (token.kind !== 'word' || !(keywords.has(token.upper) || FUNCTIONS.has(token.upper)) || keywordCase === 'preserve') return token.text
  return keywordCase === 'upper' ? token.upper : token.text.toLowerCase()
}

/**
 * The separator between two neighbouring tokens of one line. Whenever the source had no whitespace
 * between an operator and its operand, none is added (`a=1`, `1+2`, `x::text`, `-1` stay as typed);
 * existing whitespace collapses to one space.
 */
function separator(previous: FormatToken | undefined, token: FormatToken, before: FormatToken | undefined, keywords: ReadonlySet<string>): string {
  if (previous === undefined) return ''
  // Prefixed literals (`E'…'`, `N'…'`, `X'…'`, `_utf8mb4'…'`, `b'…'`, `q'[…]'`, `U&'…'`, …) must stay
  // glued to the word they touch in the source. The shared lexer does not split the prefix off the
  // quote itself, so preserve every adjacent word/string boundary, including the pieces of q'[…]'.
  if (previous.end === token.start && ((token.kind === 'string' && previous.kind === 'word') || (previous.kind === 'string' && token.kind === 'word'))) return ''
  // The same holds for numeric pieces the lexer could not merge (`0xFF`, `1e10`, `1_000`): only a
  // source-adjacent word/number is glued, so whitespace in `SELECT 1 FROM t` still becomes one space.
  if (previous.end === token.start && ((previous.kind === 'number' && (token.kind === 'word' || token.kind === 'number')) || (token.kind === 'number' && (previous.kind === 'word' || previous.kind === 'number')))) return ''
  if (token.text === ',' || token.text === ')' || token.kind === 'semicolon' || token.text === '.') return ''
  if (token.text === '(') {
    if (before !== undefined && before.kind === 'word' && OBJECT_POSITION_WORDS.has(before.upper)) return ' '
    if (previous.text === ',' && token.depth <= 1) return ' '
    if (previous.kind === 'word' && (!keywords.has(previous.upper) || FUNCTIONS.has(previous.upper))) return ''
    return (previous.text === '(' || previous.text === '.' || previous.text === ',') ? '' : ' '
  }
  if (previous.text === '.' || previous.text === '(') return ''
  // An operator glued to its operand in the source stays glued; whitespace the user typed becomes one space.
  if (previous.kind === 'symbol' || token.kind === 'symbol') return previous.end === token.start ? '' : ' '
  if (previous.end === token.start && (token.text === '::' || previous.text === '::')) return ''
  return ' '
}

function flatText(tokens: readonly FormatToken[], keywordCase: KeywordCase, keywords: ReadonlySet<string>): string {
  let text = ''
  for (const [index, token] of tokens.entries()) {
    text += separator(tokens[index - 1], token, tokens[index - 2], keywords) + caseOf(token, keywordCase, keywords)
  }
  return text
}

function indentOf(level: number, style: IndentStyle | undefined): string {
  if (style === 'tab') return '\t'.repeat(level)
  return ' '.repeat(level * (style ?? 2))
}

/** The group `( … )` starting at `open` stays inline when it is short or its items are simple literals / names. */
function groupIsInline(tokens: readonly FormatToken[], open: number, close: number, keywordCase: KeywordCase, keywords: ReadonlySet<string>): boolean {
  const inner = tokens.slice(open + 1, close)
  // Comments must keep their lines: inlining a `--` comment would make it swallow the closing `)`.
  if (inner.some((token) => token.kind === 'comment')) return false
  const text = flatText(tokens.slice(open, close + 1), keywordCase, keywords)
  if (text.length <= 30) return true
  const previous = tokens[open - 1]
  if (previous !== undefined && previous.kind === 'word' && (!keywords.has(previous.upper) || FUNCTIONS.has(previous.upper)) && text.length <= 60) return true
  if (inner.some((token) => token.text === '(')) return false
  let itemLength = 0
  for (const token of inner) {
    if (token.text === ',') { if (itemLength > 3) return false; itemLength = 0 } else itemLength += 1
  }
  return itemLength <= 3 && text.length <= 80
}

/**
 * Print one statement (or one parenthesised group) at `level`. Short content that fits the line is one
 * line; otherwise clauses start lines, commas break lines at one deeper indent, and groups recurse.
 */
function renderFormat(tokens: readonly FormatToken[], level: number, baseDepth: number, options: Required<FormatSqlOptions>, source: string, profile: SqlAuthoringProfile, keywords: ReadonlySet<string>): string {
  const lineLength = options.lineLength
  const flat = flatText(tokens, options.keywordCase, keywords)
  const fits = flat.length + indentOf(level, options.indent).length <= lineLength
  const hasLineComment = tokens.some((token) => isLineComment(token, profile))
  const hasMultilineBlock = tokens.some((token) => token.kind === 'comment' && token.text.includes('\n'))
  const leadingComment = tokens[0]!.kind === 'comment'
  // Oracle's SQL*Plus `/` stands on its own line; what follows it (a new statement) is laid out afresh.
  if (tokens[0]!.text === '/' && tokens.length > 1) return `/\n${renderFormat(tokens.slice(1), level, baseDepth, options, source, profile, keywords)}`
  if ((fits && !hasLineComment && !hasMultilineBlock && !leadingComment) || tokens.every((token) => token.kind === 'comment')) {
    if (hasMultilineBlock) return tokens.map((token) => token.text).join('\n')
    return indentOf(level, options.indent) + flat
  }
  const lines: string[] = []
  let current = ''
  let lineIndent = level
  let previous: FormatToken | undefined
  /** CASE … WHEN … THEN … END is one expression: its WHEN does not open a clause. */
  let openCases = 0
  const flush = (): void => { if (current.trim() !== '') lines.push(indentOf(lineIndent, options.indent) + current); current = ''; lineIndent = level }
  /** A token joins the current line without a leading separator while the line is still empty. */
  const glue = (token: FormatToken, at: number): string => (current === '' ? '' : separator(previous, token, tokens[at - 2], keywords))
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token.kind === 'comment') {
      if (isLineComment(token, profile)) {
        const attached = previous !== undefined && previous.end < token.start && !source.slice(previous.end, token.start).includes('\n')
        current += (attached && current !== '' ? '  ' : '') + token.text
        flush()
      } else if (token.text.includes('\n')) {
        flush()
        lines.push(...token.text.split('\n').map((line, at) => (at === 0 ? indentOf(lineIndent, options.indent) + line : line)))
      } else {
        current += (current === '' ? '' : separator(previous, token, tokens[index - 2], keywords)) + token.text
      }
      previous = token
      continue
    }
    if (token.kind === 'word' && token.depth === baseDepth) {
      if (token.upper === 'CASE') openCases += 1
      else if (token.upper === 'END' && openCases > 0) openCases -= 1
    }
    if (token.kind === 'semicolon' && token.depth === baseDepth) {
      current += ';'
      flush()
    } else if (token.text === '/' && token.depth === baseDepth && (previous === undefined || previous.kind === 'semicolon')) {
      flush()
      lines.push('/')
    } else if (token.text === '(') {
      let close = index
      for (let depth = 0; close < tokens.length; close += 1) {
        if (tokens[close]!.text === '(') depth += 1
        else if (tokens[close]!.text === ')') { depth -= 1; if (depth === 0) break }
      }
      if (close >= tokens.length) {
        // formatSqlText rejects unbalanced parentheses; never guess a close and drop tokens if reached.
        current += glue(token, index) + '('
        previous = token
        continue
      }
      const group = tokens.slice(index + 1, close)
      current += (current === '' ? '' : separator(previous, token, tokens[index - 2], keywords)) + '('
      if (groupIsInline(tokens, index, close, options.keywordCase, keywords)) {
        current += flatText(group, options.keywordCase, keywords) + ')'
      } else {
        flush()
        lines.push(renderFormat(group, level + 1, baseDepth + 1, options, source, profile, keywords))
        current = ')'
      }
      previous = tokens[close]
      index = close
    } else if (token.text === ',') {
      current += ','
      flush()
      lineIndent = level + 1
    } else if (token.depth === baseDepth && token.kind === 'word' && !(token.upper === 'WHEN' && openCases > 0)) {
      const length = clauseLength(tokens, index)
      if (length > 0) {
        flush()
        current = tokens.slice(index, index + length).map((word) => caseOf(word, options.keywordCase, keywords)).join(' ')
        previous = tokens[index + length - 1]
        index += length - 1
        // Only a list with several items breaks after its head; `SELECT 1 …` keeps the item on the head's line.
        let listHasComma = false
        for (let scan = index + 1; scan < tokens.length && tokens[scan]!.depth === baseDepth && !(tokens[scan]!.kind === 'word' && clauseLength(tokens, scan) > 0); scan += 1) {
          if (tokens[scan]!.text === ',') { listHasComma = true; break }
        }
        if (LIST_HEADS.has(token.upper) && listHasComma) {
          flush()
          lineIndent = level + 1
        }
      } else {
        current += glue(token, index) + caseOf(token, options.keywordCase, keywords)
        previous = token
      }
    } else {
      current += glue(token, index) + caseOf(token, options.keywordCase, keywords)
      previous = token
    }
  }
  flush()
  return lines.join('\n')
}

/**
 * The full SQL formatter (ported from the M4 implementation): a statement that fits in the line limit
 * stays on one line; otherwise every major clause starts a line, list items go one per line indented, a
 * long parenthesised group nests by one step while a short one stays inline; literals, quoted identifiers
 * and comments are never altered. The only deliberate difference from the old printer: an operator that
 * was glued to its operand in the source stays glued (`a=1` does not become `a = 1`).
 */
export function formatSqlText(sql: string, profile: SqlAuthoringProfile, options: FormatSqlOptions = {}): string {
  const settings: Required<FormatSqlOptions> = { keywordCase: options.keywordCase ?? 'upper', indent: options.indent ?? 2, lineLength: options.lineLength ?? 80 }
  const keywords: ReadonlySet<string> = new Set([...profile.keywords.map((word) => word.toUpperCase()), ...CORE_KEYWORDS])
  let tokens: FormatToken[]
  try { tokens = formatterTokens(sql, profile) } catch { return sql }
  if (tokens.length === 0) return sql.trim()
  // The formatter only rewrites balanced parentheses: unbalanced input is returned verbatim.
  let depth = 0
  let balanced = true
  for (const token of tokens) {
    if (token.text === '(') depth += 1
    else if (token.text === ')') { depth -= 1; if (depth < 0) { balanced = false; break } }
  }
  if (!balanced || depth !== 0) return sql
  // Statements end at a depth-0 `;` (kept with its statement); a trailing group without one is a statement too.
  const groups: FormatToken[][] = []
  let current: FormatToken[] = []
  for (const token of tokens) {
    current.push(token)
    if (token.kind === 'semicolon' && token.depth === 0) { groups.push(current); current = [] }
  }
  if (current.length > 0) groups.push(current)
  const pieces: string[] = []
  groups.forEach((group, index) => {
    const previous = groups[index - 1]
    if (previous !== undefined) {
      const between = sql.slice(previous[previous.length - 1]!.end, group[0]!.start)
      pieces.push(between.includes('\n\n') || /\n[ \t]*\n/.test(between) ? '\n\n' : '\n')
    }
    pieces.push(renderFormat(group, 0, 0, settings, sql, profile, keywords))
  })
  return pieces.join('')
}

/**
 * A follow-up SELECT for "view data" uses only authoring facts (quote character and namespace
 * path). `columns` lets the table editor read the described identity columns explicitly — Oracle's
 * ROWID pseudocolumn is not part of `SELECT *`.
 */
export function previewSelect(profile: SqlAuthoringProfile, namespace: readonly string[], name: string, columns?: readonly string[]): string {
  const quote = (identifier: string): string => `${profile.identifierQuote}${identifier.split(profile.identifierQuote).join(profile.identifierQuote + profile.identifierQuote)}${profile.identifierQuote}`
  const path = [...namespace, name].map(quote).join('.')
  const select = columns === undefined || columns.length === 0
    ? '*'
    : columns.map((column) => column.toUpperCase() === 'ROWID' ? 'ROWID' : quote(column)).join(', ')
  return `SELECT ${select} FROM ${path};`
}
