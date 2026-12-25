/**
 * SQL lexical facts and statement boundaries — the product-neutral scanner shipped by the Driver
 * SDK and driven entirely by the DriverPack's `SqlAuthoringProfile`. Both the Host (which gates and
 * executes) and the Client (which highlights "current statement") consume this one implementation;
 * permission and policy decisions live in Core. Pure text in, ranges out: no zod, no runtime.
 *
 * Rules:
 * - `;` outside strings, quoted identifiers, comments, dollar quotes, Oracle q-quotes and parentheses
 *   ends a statement; leading whitespace and batch-separator lines (Oracle `/`, SQL Server `GO`) are
 *   never part of one. A `batchTerminator` line ends the statement before it and is itself no statement.
 * - A block — an Oracle anonymous block (`BEGIN/DECLARE … END;`) or a `CREATE <routine>` body written
 *   with `BEGIN … END` nesting — is one piece ending at the `;` after its outermost `END`. A block
 *   whose nesting never closes extends to the end of the text rather than being cut at an inner `;`.
 *   The openers are the profile's `blockOpeners` (default BEGIN CASE LOOP IF REPEAT); `END <word>`
 *   closes the level of that word, a bare `END` closes the innermost one.
 * - Text the splitter cannot read with certainty (an unterminated comment or literal, a full-width
 *   `；`) throws `SqlBoundaryError`; callers never fall back to splitting on `;`.
 *
 * Version 1 profiles keep their behaviour: every optional field below falls back to the version 1 rule.
 */
import type { SqlAuthoringProfile } from './wire.ts'
import { lineCommentBoundaryAt, lineCommentRequiresWhitespace } from './sql.ts'

export interface SqlStatementRange {
  readonly sql: string
  readonly start: number
  readonly end: number
}

export class SqlBoundaryError extends Error {
  readonly position: number
  constructor(message: string, position: number) {
    super(message)
    this.name = 'SqlBoundaryError'
    this.position = position
  }
}

/** Session-sensitive lexical facts (for example derived from `@@sql_mode`) that override a static authoring profile. */
export interface SqlLexicalOverrides {
  readonly stringEscape?: SqlAuthoringProfile['stringEscape']
  readonly extraStringQuotes?: SqlAuthoringProfile['extraStringQuotes']
  readonly lineCommentWhitespaceMarkers?: readonly string[]
}

/**
 * Derive an effective authoring profile from a static one plus live session facts. Pure: callers
 * replace the profile used for split/classification when the session fact changes (for example
 * MySQL `NO_BACKSLASH_ESCAPES` changes `stringEscape` to `standard`, and `ANSI_QUOTES` removes `"`
 * from `extraStringQuotes`). Omitted fields keep the static profile's value.
 */
export function withSqlLexicalOverrides(profile: SqlAuthoringProfile, overrides: SqlLexicalOverrides): SqlAuthoringProfile {
  return {
    ...profile,
    ...(overrides.stringEscape === undefined ? {} : { stringEscape: overrides.stringEscape }),
    ...(overrides.extraStringQuotes === undefined ? {} : { extraStringQuotes: [...overrides.extraStringQuotes] }),
    ...(overrides.lineCommentWhitespaceMarkers === undefined ? {} : { lineCommentWhitespaceMarkers: [...overrides.lineCommentWhitespaceMarkers] }),
  }
}

/** How far a lexical run extends and whether it closes before the end of the text. */
export interface LexicalScan {
  readonly end: number
  readonly closed: boolean
}

const DEFAULT_BLOCK_OPENERS: readonly string[] = Object.freeze(['BEGIN', 'CASE', 'LOOP', 'IF', 'REPEAT'])

function isWordChar(ch: string | undefined): boolean { return ch !== undefined && (/[A-Za-z0-9_$]/.test(ch)) }

/** The profile's block openers, upper-cased; the version 1 default when none is declared. */
export function blockOpenersOf(profile: SqlAuthoringProfile): ReadonlySet<string> {
  return new Set((profile.blockOpeners ?? DEFAULT_BLOCK_OPENERS).map((word) => word.toUpperCase()))
}

/** Words whose `END <word>` closes a nesting level: the openers plus LOOP/CASE/IF/REPEAT/WHILE spellings. */
function endKindsOf(profile: SqlAuthoringProfile): ReadonlySet<string> {
  return new Set([...blockOpenersOf(profile), 'LOOP', 'CASE', 'IF', 'REPEAT', 'WHILE'])
}

/** True when `at` is the first non-blank character of its line. */
function atLineStart(sql: string, at: number): boolean {
  for (let i = at - 1; i >= 0; i -= 1) {
    const ch = sql[i]!
    if (ch === '\n') return true
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') return false
  }
  return true
}

interface BatchTerminator { readonly text: string; readonly upper: string; readonly alphabetic: boolean }
function batchTerminators(profile: SqlAuthoringProfile): readonly BatchTerminator[] {
  const text = profile.batchTerminator
  if (text === '') return []
  return [{ text, upper: text.toUpperCase(), alphabetic: /^[A-Za-z]+$/.test(text) }]
}

/**
 * End index (exclusive, before the line break) of a batch terminator line starting at `from`, or -1.
 * An alphabetic terminator may be followed by a repeat count (`GO 5`); a symbol terminator (`/`) must
 * be alone on its line.
 */
function batchTerminatorLineEnd(sql: string, from: number, terminator: BatchTerminator): number {
  // Batch separators are words/keywords, not case-sensitive literals (`go` is T-SQL `GO`).
  if (sql.slice(from, from + terminator.text.length).toUpperCase() !== terminator.upper) return -1
  let i = from + terminator.text.length
  const eol = sql.indexOf('\n', i)
  const lineEnd = eol < 0 ? sql.length : eol
  // A word terminator must not be the prefix of a longer word (GOES).
  if (terminator.alphabetic && i < lineEnd && isWordChar(sql[i])) return -1
  while (i < lineEnd && (sql[i] === ' ' || sql[i] === '\t' || sql[i] === '\r')) i += 1
  if (i < lineEnd) {
    if (!terminator.alphabetic) return -1
    const rest = sql.slice(i, lineEnd).trim()
    if (!/^\d+$/.test(rest)) return -1
  }
  return eol < 0 ? sql.length : eol + 1
}

/** Index just past a comment starting at `from`, or -1 when none does. */
export function scanComment(profile: SqlAuthoringProfile, sql: string, from: number): LexicalScan | undefined {
  for (const marker of profile.lineComments) {
    if (!sql.startsWith(marker, from)) continue
    if (lineCommentRequiresWhitespace(profile, marker) && !lineCommentBoundaryAt(sql, from + marker.length)) continue
    const end = /[\r\n]/.exec(sql.slice(from + marker.length))
    if (end === null) return { end: sql.length, closed: true }
    const at = from + marker.length + end.index
    return { end: sql[at] === '\r' && sql[at + 1] === '\n' ? at + 2 : at + 1, closed: true }
  }
  const block = profile.blockComments.find((candidate) => sql.startsWith(candidate.start, from))
  if (block !== undefined) {
    if (block.nested === true) {
      let depth = 1
      let i = from + block.start.length
      while (i < sql.length && depth > 0) {
        if (sql.startsWith(block.start, i)) { depth += 1; i += block.start.length }
        else if (sql.startsWith(block.end, i)) { depth -= 1; i += block.end.length }
        else i += 1
      }
      return { end: i, closed: depth === 0 }
    }
    const end = sql.indexOf(block.end, from + block.start.length)
    return { end: end < 0 ? sql.length : end + block.end.length, closed: end >= 0 }
  }
  return undefined
}

/**
 * An executable comment (MySQL `/*!` … `*` `/`, optionally with a 5–6 digit version after the
 * marker) starting at `from`: the body is SQL the server runs. The comment is one lexical run for
 * boundaries; the statement skeleton keeps its body (see `executableCommentBody`).
 */
export function scanExecutableComment(profile: SqlAuthoringProfile, sql: string, from: number): LexicalScan & { readonly body: readonly [number, number] } | undefined {
  const opener = profile.executableComments?.find((candidate) => sql.startsWith(candidate, from))
  if (opener === undefined) return undefined
  const block = profile.blockComments.find((candidate) => candidate.start.length <= opener.length && opener.startsWith(candidate.start))
    ?? { start: opener, end: '*/' }
  const end = sql.indexOf(block.end, from + opener.length)
  const bodyStart = from + opener.length
  return { end: end < 0 ? sql.length : end + block.end.length, closed: end >= 0, body: [bodyStart, end < 0 ? sql.length : end] }
}

/** Body of the executable comment at `from` with the opener and an optional version number stripped; undefined when none. */
export function executableCommentBody(profile: SqlAuthoringProfile, sql: string, from: number): string | undefined {
  const scan = scanExecutableComment(profile, sql, from)
  if (scan === undefined) return undefined
  return sql.slice(scan.body[0], scan.body[1]).replace(/^\d{5,6}/, '').trim()
}

/**
 * A same-length SQL view in which executable-comment framing and version digits are blanked, so
 * the ordinary lexical engine sees the body as code at its original offsets. Ordinary comments,
 * quoted strings and dollar/q-quoted text are copied verbatim (a `/*!` inside them is not code).
 * `splitSqlBoundaries` keeps slicing the original SQL, hence returned ranges still carry the
 * original executable-comment delimiters.
 */
export function expandExecutableComments(profile: SqlAuthoringProfile, sql: string): string {
  if (profile.executableComments.length === 0) return sql
  let out = ''
  let i = 0
  while (i < sql.length) {
    const executable = scanExecutableComment(profile, sql, i)
    if (executable !== undefined) {
      if (!executable.closed) throw new SqlBoundaryError('Unterminated executable comment: the statement boundaries cannot be known.', i)
      const version = /^\d{5,6}/.exec(sql.slice(executable.body[0], executable.body[1]))
      const codeFrom = executable.body[0] + (version?.[0].length ?? 0)
      out += ' '.repeat(codeFrom - i)
      out += expandExecutableComments(profile, sql.slice(codeFrom, executable.body[1]))
      out += ' '.repeat(executable.end - executable.body[1])
      i = executable.end
      continue
    }
    const ordinary = scanLexicalRun(profile, sql, i)
    if (ordinary !== undefined) {
      if (!ordinary.closed) throw new SqlBoundaryError('Unterminated comment or literal: the statement boundaries cannot be known.', i)
      out += sql.slice(i, ordinary.end)
      i = ordinary.end
      continue
    }
    out += sql[i]!
    i += 1
  }
  return out
}

function scanBracketIdentifier(sql: string, from: number): LexicalScan {
  let i = from + 1
  while (i < sql.length) {
    if (sql[i] === ']') {
      if (sql[i + 1] === ']') { i += 2; continue }
      return { end: i + 1, closed: true }
    }
    i += 1
  }
  return { end: sql.length, closed: false }
}

function scanQuotedBody(sql: string, from: number, quote: string, backslash: boolean): LexicalScan {
  let i = from + 1
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) { i += 2; continue }
      return { end: i + 1, closed: true }
    }
    if (backslash && sql[i] === '\\') { i += 2; continue }
    i += 1
  }
  return { end: sql.length, closed: false }
}

/**
 * The string / quoted-identifier run starting at `from`: the string quote, extra string quotes,
 * the identifier quote (`` ` ``, `"`, or a bracketed `[name]`), and escape-prefixed strings
 * (`E'…'`, `n'…'`) whose body always takes backslash escapes.
 */
export function scanQuoted(profile: SqlAuthoringProfile, sql: string, from: number): LexicalScan | undefined {
  const ch = sql[from]
  if (ch === undefined) return undefined
  if (ch === '[' && profile.identifierQuote === '[') return scanBracketIdentifier(sql, from)
  const leading = sql.slice(from, from + Math.max(0, ...(profile.escapeStringPrefixes ?? []).map((candidate) => candidate.length)))
  const prefix = profile.escapeStringPrefixes?.find((candidate) => candidate.length > 0 && leading.slice(0, candidate.length).toUpperCase() === candidate.toUpperCase())
  if (prefix !== undefined && sql[from + prefix.length] === profile.stringQuote && !isWordChar(sql[from - 1])) {
    return scanQuotedBody(sql, from + prefix.length, profile.stringQuote, true)
  }
  const isString = ch === profile.stringQuote || profile.extraStringQuotes?.includes(ch) === true
  if (isString) return scanQuotedBody(sql, from, ch, profile.stringEscape === 'backslash')
  if (ch === profile.identifierQuote) return scanQuotedBody(sql, from, ch, false)
  return undefined
}

export function scanDollar(profile: SqlAuthoringProfile, sql: string, from: number): LexicalScan | undefined {
  if (!profile.supportsDollarQuote || sql[from] !== '$') return undefined
  const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(from, from + 64))?.[0]
  if (tag === undefined) return undefined
  const end = sql.indexOf(tag, from + tag.length)
  return { end: end < 0 ? sql.length : end + tag.length, closed: end >= 0 }
}

/** Oracle `q'[…]'`: the delimiter is `[ ( { <` paired with `] ) } >`, or any other single character. */
export function scanQQuote(profile: SqlAuthoringProfile, sql: string, from: number): LexicalScan | undefined {
  if (profile.supportsQQuote !== true) return undefined
  const national = (sql[from] === 'n' || sql[from] === 'N') && (sql[from + 1] === 'q' || sql[from + 1] === 'Q')
  const quoteAt = national ? from + 1 : from
  if ((sql[quoteAt] !== 'q' && sql[quoteAt] !== 'Q') || sql[quoteAt + 1] !== "'") return undefined
  const open = sql[quoteAt + 2]
  if (open === undefined) return { end: sql.length, closed: false }
  const close = open === '[' ? ']' : open === '(' ? ')' : open === '{' ? '}' : open === '<' ? '>' : open
  const at = sql.indexOf(`${close}'`, quoteAt + 3)
  return { end: at < 0 ? sql.length : at + 2, closed: at >= 0 }
}

/** The comment, q-quoted, quoted or dollar-quoted run starting at `from`; `undefined` when none does. */
export function scanLexicalRun(profile: SqlAuthoringProfile, sql: string, from: number): LexicalScan | undefined {
  return scanComment(profile, sql, from) ?? scanQQuote(profile, sql, from) ?? scanQuoted(profile, sql, from) ?? scanDollar(profile, sql, from)
}

export interface SqlToken {
  readonly kind: 'word' | 'semi'
  readonly start: number
  readonly end: number
  readonly upper: string
  /** Number of open parentheses before the token; statement boundaries only exist at depth 0. */
  readonly depth: number
}

interface ExecutableSpan {
  readonly from: number
  readonly codeFrom: number
  readonly bodyEnd: number
  readonly end: number
  readonly prefix: string
  readonly suffix: string
}

/** Top-level executable-comment spans; lexical literals/ordinary comments are skipped. */
function executableSpans(profile: SqlAuthoringProfile, sql: string): ExecutableSpan[] {
  if (profile.executableComments.length === 0) return []
  const spans: ExecutableSpan[] = []
  let i = 0
  while (i < sql.length) {
    const executable = scanExecutableComment(profile, sql, i)
    if (executable !== undefined) {
      const version = /^\d{5,6}/.exec(sql.slice(executable.body[0], executable.body[1]))
      const codeFrom = executable.body[0] + (version?.[0].length ?? 0)
      spans.push({
        from: i, codeFrom, bodyEnd: executable.body[1], end: executable.end,
        prefix: sql.slice(i, codeFrom), suffix: sql.slice(executable.body[1], executable.end),
      })
      i = executable.end
      continue
    }
    const ordinary = scanLexicalRun(profile, sql, i)
    if (ordinary !== undefined) { i = ordinary.end; continue }
    i += 1
  }
  return spans
}

/**
 * If slicing at a semicolon cuts through an executable comment body, each fragment must still be
 * executable on its own: the first fragment gets the closing marker, a later fragment gets the
 * original opener/version. Otherwise the server would receive half a comment (invalid SQL).
 */
function wrapExecutableFragment(sql: string, from: number, to: number, text: string, spans: readonly ExecutableSpan[]): string {
  let prefix = ''
  let suffix = ''
  for (const span of spans) {
    if (from >= span.codeFrom && from < span.bodyEnd) prefix = span.prefix
    if (to > span.codeFrom && to < span.bodyEnd) suffix = span.suffix
  }
  const before = prefix !== '' && !/\s$/.test(prefix) && !/^\s/.test(text) ? ' ' : ''
  const after = suffix !== '' && !/\s$/.test(text) && !/^\s/.test(suffix) ? ' ' : ''
  return `${prefix}${before}${text}${after}${suffix}`
}

/** `AS` of a package or type body header: the wrapper's `AS … END` is a nesting level of its own. */
const HEADER_OPENERS = new Set(['AS'])
// `IF` opens a block only at a statement start; MySQL's `IF(a, b, c)` function is an expression.
const IF_STATEMENT_STARTS = new Set(['THEN', 'ELSE', 'DO', 'LOOP', 'BEGIN', 'WHEN', 'REPEAT'])
// `REPEAT` opens a loop only as a statement; MySQL's `REPEAT('x', 3)` function is an expression.
const REPEAT_STATEMENT_STARTS = new Set(['THEN', 'ELSE', 'LOOP', 'BEGIN', 'REPEAT'])
// Words that identify a non-routine CREATE before any routine keyword is seen (CREATE VIEW ... AS SELECT FUNCTION …).
const NON_ROUTINE_CREATE = new Set([
  'VIEW', 'TABLE', 'INDEX', 'UNIQUE', 'FULLTEXT', 'SPATIAL', 'DATABASE', 'SCHEMA', 'USER', 'ROLE',
  'SEQUENCE', 'SYNONYM', 'TABLESPACE', 'SERVER', 'AGGREGATE', 'OPERATOR', 'CAST', 'COLLATION',
  'CONVERSION', 'DOMAIN', 'EXTENSION', 'PUBLICATION', 'SUBSCRIPTION', 'STATISTICS', 'POLICY', 'RULE',
  'FOREIGN', 'ACCESS', 'TRANSFORM', 'MATERIALIZED', 'RESOURCE', 'CONNECTION', 'LOGFILE', 'EDITION',
])

function opensBlock(word: string, previous: SqlToken | undefined): boolean {
  if (word === 'IF') return previous === undefined || previous.kind === 'semi' || IF_STATEMENT_STARTS.has(previous.upper)
  if (word === 'REPEAT') return previous === undefined || previous.kind === 'semi' || REPEAT_STATEMENT_STARTS.has(previous.upper)
  return true
}

function isWordStart(ch: string): boolean { return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' }

/** Words and top-level-relevant symbols with their parenthesis depth; throws on unterminated runs. */
export function tokenizeSql(profile: SqlAuthoringProfile, sql: string): SqlToken[] {
  const lexicalSql = expandExecutableComments(profile, sql)
  const tokens: SqlToken[] = []
  const depth = { current: 0 }
  const terminators = batchTerminators(profile)
  let i = 0
  while (i < sql.length) {
    if (terminators.length > 0 && atLineStart(sql, i)) {
      let lineEnd = -1
      for (const terminator of terminators) {
        lineEnd = batchTerminatorLineEnd(sql, i, terminator)
        if (lineEnd >= 0) break
      }
      if (lineEnd >= 0) {
        tokens.push({ kind: 'semi', start: i, end: lineEnd, upper: ';', depth: depth.current })
        i = lineEnd
        continue
      }
    }
    const scan = scanLexicalRun(profile, lexicalSql, i)
    if (scan !== undefined) {
      if (!scan.closed) throw new SqlBoundaryError('Unterminated comment or literal: the statement boundaries cannot be known.', i)
      i = scan.end
      continue
    }
    const ch = lexicalSql[i]!
    if (ch === '\uFF1B') {
      throw new SqlBoundaryError('A full-width "；" is not a statement separator; switch the input method to ASCII and retry.', i)
    }
    if (ch === ';') { tokens.push({ kind: 'semi', start: i, end: i + 1, upper: ';', depth: depth.current }); i += 1; continue }
    if (ch === '(') { depth.current += 1; i += 1; continue }
    if (ch === ')') { depth.current = Math.max(0, depth.current - 1); i += 1; continue }
    if (isWordStart(ch)) {
      let j = i + 1
      while (j < lexicalSql.length && isWordChar(lexicalSql[j])) j += 1
      tokens.push({ kind: 'word', start: i, end: j, upper: lexicalSql.slice(i, j).toUpperCase(), depth: depth.current })
      i = j
      continue
    }
    i += 1
  }
  return tokens
}

/**
 * Statement text with its leading whitespace and batch-terminator lines removed, plus the offset
 * where the text starts; `undefined` for whitespace-only text.
 */
function trimStatement(raw: string, terminator: string | undefined): { readonly text: string; readonly start: number } | undefined {
  let at = 0
  const separator = terminator?.toUpperCase()
  for (;;) {
    while (at < raw.length && /\s/.test(raw[at]!)) at += 1
    if (separator === undefined) break
    const eol = raw.indexOf('\n', at)
    const lineEnd = eol < 0 ? raw.length : eol
    if (raw.slice(at, lineEnd).trim().toUpperCase() !== separator) break
    at = eol < 0 ? raw.length : eol + 1
  }
  let end = raw.length
  while (end > at && /\s/.test(raw[end - 1]!)) end -= 1
  if (end <= at) return undefined
  return { text: raw.slice(at, end), start: at }
}

/** Exact source ranges of every statement in `sql`, in order; never includes a trailing `;`. */
export function splitSqlBoundaries(sql: string, profile: SqlAuthoringProfile): SqlStatementRange[] {
  const tokens = tokenizeSql(profile, sql)
  const executable = executableSpans(profile, sql)
  const routineWords = new Set((profile.routineObjectKeywords ?? []).map((word) => word.toUpperCase()))
  const openers = blockOpenersOf(profile)
  const endKinds = endKindsOf(profile)
  const ranges: SqlStatementRange[] = []
  const push = (from: number, to: number): void => {
    const trimmed = trimStatement(sql.slice(from, to), profile.batchTerminator === '' ? undefined : profile.batchTerminator)
    if (trimmed === undefined) return
    const start = from + trimmed.start
    const end = start + trimmed.text.length
    // A semicolon at the end of an executable body leaves only its closing marker before the outer
    // semicolon. That fragment is framing, not a statement.
    if (executable.some((span) => start >= span.bodyEnd && end <= span.end)) return
    ranges.push({ sql: wrapExecutableFragment(sql, start, to, trimmed.text, executable), start, end })
  }

  let index = 0
  let segmentStart = 0
  while (index < tokens.length) {
    const first = tokens[index]!
    let mode: 'plain' | 'anonymous' | 'routine' = 'plain'
    let wrapper = false
    let routineKinds: string[] = []
    if (first.kind === 'word' && first.depth === 0) {
      if (profile.anonymousBlock === true && (first.upper === 'BEGIN' || first.upper === 'DECLARE')) mode = 'anonymous'
      else if (profile.anonymousBlock === true && first.upper === 'WITH') {
        // Oracle 12c+ supports local PL/SQL declarations before the main query:
        //   WITH FUNCTION f … IS BEGIN … END; PROCEDURE p … IS BEGIN … END; SELECT …
        // The declaration is PL/SQL (semicolons inside END; are not boundaries), while the main
        // query after the last declaration is ordinary SQL ending at its own top-level semicolon.
        const next = tokens.slice(index + 1).find((token) => token.kind === 'word' && token.depth === 0)
        if (next?.upper === 'FUNCTION' || next?.upper === 'PROCEDURE') mode = 'anonymous'
      }
      else if (first.upper === 'CREATE') {
        const words: string[] = []
        let sawRoutine = false
        for (let k = index + 1; k < tokens.length; k += 1) {
          const token = tokens[k]!
          if (token.kind === 'semi') break
          if (token.kind !== 'word' || token.depth !== 0) continue
          words.push(token.upper)
          if (routineWords.has(token.upper)) {
            mode = 'routine'
            sawRoutine = true
            if (!routineKinds.includes(token.upper)) routineKinds.push(token.upper)
            continue
          }
          if (sawRoutine) {
            // Keep the word after TYPE/PACKAGE so TYPE BODY and PACKAGE BODY are still recognised.
            break
          }
          if (NON_ROUTINE_CREATE.has(token.upper)) break
        }
        wrapper = words.includes('PACKAGE') || (words.includes('TYPE') && words.includes('BODY'))
      }
    }

    let end = -1
    if (mode === 'plain') {
      for (let k = index; k < tokens.length; k += 1) {
        if (tokens[k]!.kind === 'semi' && tokens[k]!.depth === 0) { end = k; break }
      }
    } else {
      const stack: string[] = []
      const hasTopLevelBegin = tokens.some((token, at) => at > index && token.kind === 'word' && token.depth === 0 && token.upper === 'BEGIN')
      const plsql = profile.anonymousBlock === true
      // Oracle PL/SQL: an anonymous DECLARE block and a standalone PROCEDURE/FUNCTION/TRIGGER may
      // declare nested subprograms before their main BEGIN. Track that declaration section so a
      // nested subprogram's BEGIN…END cannot pop the outer block. Package/type bodies keep their
      // wrapper AS level and are handled by the ordinary stack below.
      const plsqlDeclarations = plsql && (
        mode === 'anonymous'
        || (!wrapper && hasTopLevelBegin && routineKinds.some((word) => word === 'PROCEDURE' || word === 'FUNCTION' || word === 'TRIGGER'))
      )
      if (plsqlDeclarations) {
        const withPlsql = first.upper === 'WITH'
        const anonymous = mode === 'anonymous' && !withPlsql
        const subprograms: { declared: boolean }[] = []
        let bodyStarted = anonymous && first.upper === 'BEGIN'
        let declaring = (anonymous && first.upper === 'DECLARE') || withPlsql
        let afterEnd = false
        let endedBegin = false
        for (let k = anonymous ? index : index + 1; k < tokens.length; k += 1) {
          const token = tokens[k]!
          if (token.kind === 'semi') {
            if (token.depth !== 0) continue
            const closedSubprogramBody = afterEnd && endedBegin
            afterEnd = false
            endedBegin = false
            if (closedSubprogramBody && stack[stack.length - 1] === 'SUBPROGRAM') { stack.pop(); subprograms.pop(); continue }
            if (stack[stack.length - 1] === 'SUBPROGRAM' && subprograms[subprograms.length - 1]?.declared === false) {
              // A forward declaration (`PROCEDURE p;`) has no IS/AS section: its semicolon also ends it.
              stack.pop(); subprograms.pop(); continue
            }
            if (stack.length === 0 && (bodyStarted || (!anonymous && !declaring))) { end = k; break }
            continue
          }
          if (token.kind !== 'word' || token.depth !== 0) continue
          if (afterEnd) continue // trailing END label/name before its semicolon
          const word = token.upper
          if (withPlsql && !bodyStarted && stack.length === 0 && subprograms.length === 0
            && (word === 'SELECT' || word === 'INSERT' || word === 'UPDATE' || word === 'DELETE' || word === 'MERGE')) {
            bodyStarted = true
            declaring = false
            continue
          }
          if (!bodyStarted && declaring && (word === 'PROCEDURE' || word === 'FUNCTION')) {
            stack.push('SUBPROGRAM')
            subprograms.push({ declared: false })
            continue
          }
          if (stack[stack.length - 1] === 'SUBPROGRAM' && (word === 'IS' || word === 'AS' || word === 'DECLARE')) {
            const current = subprograms[subprograms.length - 1]
            if (current !== undefined) current.declared = true
          }
          if (!anonymous && !bodyStarted && word === 'LANGUAGE') {
            // Oracle call spec (`IS LANGUAGE JAVA NAME '…';`): an external routine has no PL/SQL body.
            if (stack.length === 0) { declaring = false; continue }
            if (stack[stack.length - 1] === 'SUBPROGRAM') {
              const current = subprograms[subprograms.length - 1]
              if (current !== undefined) current.declared = false
              continue
            }
          }
          if (!anonymous && !bodyStarted && !declaring && stack.length === 0 && (word === 'IS' || word === 'AS' || word === 'DECLARE')) { declaring = true; continue }
          if (word === 'END') {
            const next = tokens[k + 1]
            if (next !== undefined && next.kind === 'word' && endKinds.has(next.upper)) {
              k += 1
              if (stack[stack.length - 1] === next.upper) stack.pop()
            } else {
              const popped = stack.pop()
              afterEnd = true
              endedBegin = popped === 'BEGIN'
            }
            continue
          }
          if (word === 'BEGIN') {
            if (!bodyStarted && stack.length === 0) bodyStarted = true
            stack.push('BEGIN')
            continue
          }
          if (openers.has(word)) {
            const previous = tokens[k - 1]
            if (!opensBlock(word, previous)) continue
            stack.push(word)
          }
        }
      } else {
        // Before the first opener a `;` ends a routine without a body (`CREATE TRIGGER … EXECUTE f()`),
        // but never a `DECLARE` section of an anonymous block.
        let opened = mode !== 'anonymous'
        for (let k = mode === 'anonymous' ? index : index + 1; k < tokens.length; k += 1) {
          const token = tokens[k]!
          if (token.kind === 'semi') {
            if (token.depth === 0 && stack.length === 0 && opened) { end = k; break }
            continue
          }
          if (token.kind !== 'word' || token.depth !== 0) continue
          if (openers.has(token.upper)) {
            const previous = tokens[k - 1]
            if (!opensBlock(token.upper, previous)) continue
            stack.push(token.upper); opened = true; continue
          }
          // `CREATE PROCEDURE p IS BEGIN … END;` shares one END between its IS section and its block, so
          // IS/AS opens a level only inside package and type bodies.
          if (wrapper && stack.length === 0 && HEADER_OPENERS.has(token.upper)) { stack.push(token.upper); opened = true; continue }
          if (token.upper === 'END') {
            const next = tokens[k + 1]
            // `END IF` / `END LOOP` / `END CASE` / `END REPEAT` / `END WHILE` close that kind; an `IF (…)`
            // condition that was not counted leaves the stack holding BEGIN, which the final bare `END` closes.
            if (next !== undefined && next.kind === 'word' && endKinds.has(next.upper)) {
              k += 1
              if (stack[stack.length - 1] === next.upper) stack.pop()
            } else stack.pop()
          }
        }
      }
    }

    const stop = end < 0 ? tokens.length - 1 : end
    const last = tokens[stop]!
    push(segmentStart, end < 0 ? sql.length : last.start)
    index = stop + 1
    segmentStart = end < 0 ? sql.length : last.end
  }
  return ranges
}
