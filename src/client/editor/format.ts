/**
 * Lightweight SQL formatter (M4 round 4, D31 — the fallback the design planned for). Spike B measured
 * `sql-formatter`: its single entry is 287 KB minified (every dialect in one file, nothing to shake), over
 * the 180 KB budget, so the workbench formats with its own token printer instead (~250 lines). It re-emits
 * the splitter's own tokens (`shared/sql-split.ts`, the one lexer that knows every literal, identifier and
 * comment rule of the four dialects), so formatting can never change what a statement means or where it
 * ends: literals, quoted identifiers, numbers and comments come out verbatim, keywords change case, and
 * whitespace is rebuilt —
 *   • a statement that fits in 80 columns stays on one line;
 *   • otherwise every major clause (SELECT / FROM / WHERE / JOIN … / GROUP BY / …) starts a line, list
 *     items go one per line indented, a long parenthesised group nests by one step while a short one
 *     (a function call, `IN (…)` , a VALUES tuple) stays inline;
 *   • `;` ends the statement, Oracle's `/` gets its own line, comments keep their own lines, a blank line
 *     between two statements is kept.
 * The fidelity invariant is pinned against the splitter corpus (test/client/format.test.ts): formatting
 * never changes the statement count or the categories, and the token stream — whitespace and keyword case
 * aside — is identical to the original's.
 */
import { tokenize, type SqlDialect, type SqlToken, type StringEscapes } from '../../shared/index.ts'

export type KeywordCase = 'upper' | 'lower' | 'preserve'
export type IndentStyle = 2 | 4 | 'tab'

export interface FormatOptions {
  readonly keywordCase?: KeywordCase
  readonly indent?: IndentStyle
  /** The line a statement may fill before it is broken into clauses (80). */
  readonly lineLength?: number
}

export interface FormatInput {
  readonly sql: string
  readonly dialect: SqlDialect
  readonly stringEscapes?: StringEscapes
}

/** Reserved words whose case follows the keyword setting; unquoted identifiers that spell one of them change too. */
const KEYWORDS: ReadonlySet<string> = new Set((
  'SELECT FROM WHERE AND OR NOT NULL IS IN LIKE ILIKE SIMILAR TO BETWEEN EXISTS AS ON JOIN INNER LEFT RIGHT FULL OUTER CROSS NATURAL ' +
  'UNION ALL DISTINCT EXCEPT INTERSECT GROUP BY HAVING ORDER ASC DESC LIMIT OFFSET FETCH FIRST NEXT ROWS ONLY WITH RECURSIVE ' +
  'INSERT INTO VALUES UPDATE SET DELETE CREATE ALTER DROP TABLE VIEW INDEX SEQUENCE TRIGGER PROCEDURE FUNCTION PACKAGE TYPE EVENT ' +
  'PRIMARY KEY FOREIGN REFERENCES UNIQUE DEFAULT CHECK CONSTRAINT CASCADE RESTRICT NO ACTION IMMEDIATE DEFERRED ' +
  'CASE WHEN THEN ELSE END RETURNING MERGE USING MATCHED IF IGNORE REPLACE TEMP TEMPORARY DATABASE SCHEMA GRANT REVOKE ' +
  'COMMIT ROLLBACK BEGIN DECLARE SAVEPOINT TRANSACTION ISOLATION LEVEL READ WRITE EXPLAIN ANALYZE VERBOSE FORMAT PLAN ' +
  'FOR UPDATE SHARE NOWAIT LOCK MODE WAIT OVER PARTITION WINDOW QUALIFY CONNECT START PRIOR SIBLINGS NULLS ' +
  'AUTO_INCREMENT ENGINE UNSIGNED AUTOINCREMENT PRAGMA GLOB REGEXP RLIKE DUPLICATE CONFLICT DO NOTHING EXCLUDED ' +
  'INTERVAL TO CURRENT_TIMESTAMP CURRENT_DATE CURRENT_TIME ' +
  'CONSTRAINT COLLATE COMMENT VISIBLE INVISIBLE DEFINER SQL SECURITY LANGUAGE BODY RETURN CALL EXECUTE EXEC ' +
  'OVER PARTITION RANGE ROWS GROUPS UNBOUNDED PRECEDING FOLLOWING CURRENT ROW EXCLUDE TIES OTHERS ' +
  'USING TABLESPACE STORAGE GENERATED ALWAYS IDENTITY PERSISTENT VIRTUAL ROW VERSIONING SYSTEM VERSIONED ROWNUM'
).split(' ').filter((word) => word !== ''))

/** Function names: they follow the keyword case and keep their parenthesis glued (`count(*)` → `COUNT(*)`). */
const FUNCTIONS: ReadonlySet<string> = new Set((
  'COUNT SUM AVG MIN MAX COALESCE NULLIF CAST EXTRACT SUBSTRING SUBSTR TRIM LENGTH ABS ROUND FLOOR CEIL CEILING MOD NOW ' +
  'CONCAT IFNULL ISNULL NVL TO_CHAR TO_DATE DATE_TRUNC DATE_PART'
).split(' ').filter((word) => word !== ''))

/** Clause starts at a statement's top level; two-word ones consume both words. */
const CLAUSE_WORDS: ReadonlySet<string> = new Set(['SELECT', 'FROM', 'WHERE', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'VALUES', 'SET', 'RETURNING', 'WITH', 'UNION', 'EXCEPT', 'INTERSECT', 'MERGE', 'WHEN', 'START', 'CONNECT', 'WINDOW', 'QUALIFY', 'ORDER', 'GROUP', 'INSERT', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'UPDATE', 'FOR', 'INTO', 'INTO'])
/** Clause heads that introduce a list: their items start on the next line, indented one step. */
const LIST_HEADS: ReadonlySet<string> = new Set(['SELECT', 'GROUP', 'ORDER', 'SET'])
const JOIN_PREFIXES: ReadonlySet<string> = new Set(['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER'])

function isLineComment(token: SqlToken): boolean {
  return token.kind === 'comment' && !token.text.startsWith('/*')
}

/** Words a clause is made of, starting at `at` (depth checked by the caller): `GROUP BY`, `INSERT INTO`, `LEFT OUTER JOIN` … */
function clauseLength(tokens: readonly SqlToken[], at: number): number {
  const word = tokens[at]!.upper
  const next = tokens[at + 1]?.upper
  if ((word === 'GROUP' || word === 'ORDER') && next === 'BY') return 2
  if (word === 'INSERT' && next === 'INTO') return 2
  if (word === 'DELETE' && next === 'FROM') return 2
  if (word === 'UNION' && (next === 'ALL' || next === 'DISTINCT')) return 2
  if (word === 'CREATE' || word === 'ALTER' || word === 'DROP') {
    // CREATE OR REPLACE TABLE / CREATE TEMPORARY TABLE …: the object kind is part of the clause head.
    let length = 1
    let index = at + 1
    while (tokens[index] !== undefined && (tokens[index]!.kind === 'word' && (tokens[index]!.upper === 'OR' || tokens[index]!.upper === 'REPLACE' || tokens[index]!.upper === 'TEMP' || tokens[index]!.upper === 'TEMPORARY' || tokens[index]!.upper === 'UNIQUE' || tokens[index]!.upper === 'GLOBAL' || tokens[index]!.upper === 'LOCAL'))) { length++; index++ }
    if (tokens[index]?.kind === 'word') length++
    return length
  }
  if (JOIN_PREFIXES.has(word)) {
    let length = 1
    let index = at + 1
    while (tokens[index] !== undefined && tokens[index]!.kind === 'word' && JOIN_PREFIXES.has(tokens[index]!.upper)) { length++; index++ }
    return tokens[index]?.upper === 'JOIN' ? length + 1 : 0
  }
  return CLAUSE_WORDS.has(word) ? 1 : 0
}

/** Adjacent symbol characters form one operator (`<=`, `::`, `||`, `->`): merge them before printing. */
function mergeOperators(tokens: readonly SqlToken[]): SqlToken[] {
  const merged: SqlToken[] = []
  for (const token of tokens) {
    const previous = merged[merged.length - 1]
    if (previous !== undefined && previous.kind === 'symbol' && token.kind === 'symbol' && previous.end === token.start && !'(),;.'.includes(previous.text) && !'(),;.'.includes(token.text)) {
      merged[merged.length - 1] = { ...previous, text: previous.text + token.text, upper: previous.upper + token.upper, end: token.end }
    } else {
      merged.push(token)
    }
  }
  return merged
}

function caseOf(token: SqlToken, keywordCase: KeywordCase): string {
  // A terminator prints as `;` whatever the source wrote: U+FF1B `；` is a terminator to the lexer as well.
  if (token.kind === 'semicolon') return ';'
  if (token.kind !== 'word' || !(KEYWORDS.has(token.upper) || FUNCTIONS.has(token.upper)) || keywordCase === 'preserve') return token.text
  return keywordCase === 'upper' ? token.upper : token.text.toLowerCase()
}

/** Words after which a word names a table (or another object), so a following `(` is a column list, not a call. */
const OBJECT_POSITION_WORDS: ReadonlySet<string> = new Set(['INTO', 'UPDATE', 'TABLE', 'VIEW', 'FROM', 'JOIN', 'EXPLAIN', 'TRIGGER', 'PROCEDURE', 'FUNCTION', 'DATABASE', 'SCHEMA', 'INDEX', 'SEQUENCE'])

/** The separator between two neighbouring tokens of one line; `before` is the token before `previous`. */
function separator(previous: SqlToken | undefined, token: SqlToken, merged: boolean, before?: SqlToken): string {
  if (previous === undefined) return ''
  // PostgreSQL E'…' / MySQL N'…': the prefix must stay glued to the literal.
  if (token.kind === 'string' && previous.kind === 'word' && (previous.upper === 'E' || previous.upper === 'N') && previous.end === token.start) return ''
  if (token.text === ',' || token.text === ')' || token.kind === 'semicolon' || token.text === '.') return ''
  if (token.text === '(') {
    // `INSERT INTO t (a, b)`: a word in object position is a name, not a function.
    if (before !== undefined && before.kind === 'word' && OBJECT_POSITION_WORDS.has(before.upper)) return ' '
    // `VALUES (1, 2), (3, 4)`: a tuple after a top-level comma; inside a call the arguments stay glued to the
    // commas. The lexer gives `(` the depth it opens, so a top-level `(` reads 1.
    if (previous.text === ',' && token.depth <= 1) return ' '
    if (previous.kind === 'word' && (!KEYWORDS.has(previous.upper) || FUNCTIONS.has(previous.upper))) return ''
    return (previous.text === '(' || previous.text === '.' || previous.text === ',') ? '' : ' '
  }
  if (previous.text === '.' || previous.text === '(') return ''
  // `a::text`, `-1`, `+1`: an operator glued to its operand in the source stays glued.
  if (merged && previous.end === token.start && (token.text === '::' || previous.text === '::' || ((previous.text === '-' || previous.text === '+') && token.kind === 'number'))) return ''
  return ' '
}

function flatText(tokens: readonly SqlToken[], keywordCase: KeywordCase): string {
  let text = ''
  for (const [index, token] of tokens.entries()) {
    text += separator(tokens[index - 1], token, true, tokens[index - 2]) + caseOf(token, keywordCase)
  }
  return text
}

function indentOf(level: number, style: IndentStyle | undefined): string {
  if (style === 'tab') return '\t'.repeat(level)
  return ' '.repeat(level * (style ?? 2))
}

/** The group `( … )` starting at `open` stays inline when it is short or its items are simple literals / names. */
function groupIsInline(tokens: readonly SqlToken[], open: number, close: number, keywordCase: KeywordCase): boolean {
  const inner = tokens.slice(open + 1, close)
  const text = flatText(tokens.slice(open, close + 1), keywordCase)
  if (text.length <= 30) return true
  const previous = tokens[open - 1]
  if (previous !== undefined && previous.kind === 'word' && (!KEYWORDS.has(previous.upper) || FUNCTIONS.has(previous.upper)) && text.length <= 60) return true
  if (inner.some((token) => token.text === '(' || token.kind === 'comment')) return false
  let itemLength = 0
  for (const token of inner) {
    if (token.text === ',') { if (itemLength > 3) return false; itemLength = 0 } else itemLength++
  }
  return itemLength <= 3 && text.length <= 80
}

/**
 * Print one statement (or one parenthesised group) at `level`. Short content that fits the line is one line;
 * otherwise clauses start lines, commas break lines at one deeper indent, and groups recurse.
 */
function render(tokens: readonly SqlToken[], level: number, baseDepth: number, options: Required<FormatOptions>, source: string): string {
  const lineLength = options.lineLength
  const flat = flatText(tokens, options.keywordCase)
  const fits = flat.length + indentOf(level, options.indent).length <= lineLength
  const hasLineComment = tokens.some(isLineComment)
  const hasMultilineBlock = tokens.some((token) => token.kind === 'comment' && token.text.includes('\n'))
  const leadingComment = tokens[0]!.kind === 'comment'
  // Oracle's SQL*Plus `/` stands on its own line; what follows it (a new statement) is laid out afresh.
  if (tokens[0]!.text === '/' && tokens.length > 1) return `/\n${render(tokens.slice(1), level, baseDepth, options, source)}`
  if ((fits && !hasLineComment && !hasMultilineBlock && !leadingComment) || tokens.every((token) => token.kind === 'comment')) {
    if (hasMultilineBlock) return tokens.map((token) => token.text).join('\n')
    return indentOf(level, options.indent) + flat
  }
  const lines: string[] = []
  let current = ''
  let lineIndent = level
  let previous: SqlToken | undefined
  /** CASE … WHEN … THEN … END is one expression: its WHEN does not open a clause. */
  let openCases = 0
  const flush = (): void => { if (current.trim() !== '') lines.push(indentOf(lineIndent, options.indent) + current); current = ''; lineIndent = level }
  /** A token joins the current line without a leading separator while the line is still empty. */
  const glue = (token: SqlToken, at: number): string => (current === '' ? '' : separator(previous, token, true, tokens[at - 2]))
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token.kind === 'comment') {
      if (isLineComment(token)) {
        const attached = previous !== undefined && previous.end < token.start && !source.slice(previous.end, token.start).includes('\n')
        current += (attached && current !== '' ? '  ' : '') + token.text
        flush()
      } else if (token.text.includes('\n')) {
        flush()
        lines.push(...token.text.split('\n').map((line, at) => (at === 0 ? indentOf(lineIndent, options.indent) + line : line)))
      } else {
        current += (current === '' ? '' : separator(previous, token, false, tokens[index - 2])) + token.text
      }
      previous = token
      continue
    }
    if (token.kind === 'word' && token.depth === baseDepth) {
      if (token.upper === 'CASE') openCases++
      else if (token.upper === 'END' && openCases > 0) openCases--
    }
    // `;` is printed whatever the source wrote: a full-width `；` (U+FF1B) is a terminator to the lexer too.
    if (token.kind === 'semicolon' && token.depth === baseDepth) {
      current += ';'
      flush()
    } else if (token.text === '/' && token.depth === baseDepth && (previous === undefined || previous.kind === 'semicolon')) {
      flush()
      lines.push('/')
    } else if (token.text === '(') {
      let close = index
      for (let depth = 0; close < tokens.length; close++) {
        if (tokens[close]!.text === '(') depth++
        else if (tokens[close]!.text === ')') { depth--; if (depth === 0) break }
      }
      if (close >= tokens.length) close = tokens.length - 1
      const group = tokens.slice(index + 1, close)
      current += (current === '' ? '' : separator(previous, token, false, tokens[index - 2])) + '('
      if (groupIsInline(tokens, index, close, options.keywordCase)) {
        current += flatText(group, options.keywordCase) + ')'
      } else {
        flush()
        lines.push(render(group, level + 1, baseDepth + 1, options, source))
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
        current = tokens.slice(index, index + length).map((word) => caseOf(word, options.keywordCase)).join(' ')
        previous = tokens[index + length - 1]
        index += length - 1
        // Only a list with several items breaks after its head; `SELECT 1 …` keeps the item on the head's line.
        let listHasComma = false
        for (let scan = index + 1; scan < tokens.length && tokens[scan]!.depth === baseDepth && !(tokens[scan]!.kind === 'word' && clauseLength(tokens, scan) > 0); scan++) {
          if (tokens[scan]!.text === ',') { listHasComma = true; break }
        }
        if (LIST_HEADS.has(token.upper) && listHasComma) {
          flush()
          lineIndent = level + 1
        }
      } else {
        current += glue(token, index) + caseOf(token, options.keywordCase)
        previous = token
      }
    } else {
      current += glue(token, index) + caseOf(token, options.keywordCase)
      previous = token
    }
  }
  flush()
  return lines.join('\n')
}

/** Format SQL text; throws `database/split-error` for text the splitter cannot read (the caller keeps the original then). */
export function formatSql(input: FormatInput, options: FormatOptions = {}): string {
  const settings: Required<FormatOptions> = { keywordCase: options.keywordCase ?? 'upper', indent: options.indent ?? 2, lineLength: options.lineLength ?? 80 }
  const tokens = mergeOperators(tokenize(input.sql, input.dialect, input.stringEscapes ?? 'unknown', { includeComments: true }))
  if (tokens.length === 0) return input.sql.trim()
  // Statements end at a depth-0 `;` (kept with its statement); a trailing group without one is a statement too.
  const groups: SqlToken[][] = []
  let current: SqlToken[] = []
  for (const token of tokens) {
    current.push(token)
    if (token.kind === 'semicolon' && token.depth === 0) { groups.push(current); current = [] }
  }
  if (current.length > 0) groups.push(current)
  const pieces: string[] = []
  groups.forEach((group, index) => {
    const previous = groups[index - 1]
    if (previous !== undefined) {
      const between = input.sql.slice(previous[previous.length - 1]!.end, group[0]!.start)
      pieces.push(between.includes('\n\n') || /\n[ \t]*\n/.test(between) ? '\n\n' : '\n')
    }
    pieces.push(render(group, 0, 0, settings, input.sql))
  })
  return pieces.join('')
}
