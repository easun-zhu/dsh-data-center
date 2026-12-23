/**
 * SQL lexical facts and statement boundaries — the product-neutral scanner shipped by the Driver
 * SDK and driven entirely by the DriverPack's `SqlAuthoringProfile`. Both the Host (which gates and
 * executes) and the Client (which highlights "current statement") consume this one implementation;
 * permission and policy decisions live in Core. Pure text in, ranges out: no zod, no runtime.
 *
 * Rules:
 * - `;` outside strings, quoted identifiers, comments, dollar quotes, Oracle q-quotes and parentheses
 *   ends a statement; leading whitespace and batch-separator lines (Oracle `/`) are never part of one.
 * - A block — an Oracle anonymous block (`BEGIN/DECLARE … END;`) or a `CREATE <routine>` body written
 *   with `BEGIN … END` nesting — is one piece ending at the `;` after its outermost `END`. A block
 *   whose nesting never closes extends to the end of the text rather than being cut at an inner `;`.
 * - Text the splitter cannot read with certainty (an unterminated comment or literal, a full-width
 *   `；`) throws `SqlBoundaryError`; callers never fall back to splitting on `;`.
 */
import type { SqlAuthoringProfile } from './wire.ts'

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

/** How far a lexical run extends and whether it closes before the end of the text. */
export interface LexicalScan {
  readonly end: number
  readonly closed: boolean
}

export function scanComment(profile: SqlAuthoringProfile, sql: string, from: number): LexicalScan | undefined {
  const line = profile.lineComments.find((marker) => sql.startsWith(marker, from))
  if (line !== undefined) { const eol = sql.indexOf('\n', from + line.length); return { end: eol < 0 ? sql.length : eol + 1, closed: true } }
  const block = profile.blockComments.find((candidate) => sql.startsWith(candidate.start, from))
  if (block !== undefined) {
    const end = sql.indexOf(block.end, from + block.start.length)
    return { end: end < 0 ? sql.length : end + block.end.length, closed: end >= 0 }
  }
  return undefined
}

export function scanQuoted(profile: SqlAuthoringProfile, sql: string, from: number): LexicalScan | undefined {
  const ch = sql[from]
  if (ch !== profile.stringQuote && ch !== profile.identifierQuote) return undefined
  const backslash = ch === profile.stringQuote && profile.stringEscape === 'backslash'
  let i = from + 1
  while (i < sql.length) {
    if (sql[i] === ch) {
      if (sql[i + 1] === ch) { i += 2; continue }
      return { end: i + 1, closed: true }
    }
    if (backslash && sql[i] === '\\') { i += 2; continue }
    i += 1
  }
  return { end: sql.length, closed: false }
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

const BLOCK_OPENERS = new Set(['BEGIN', 'CASE', 'LOOP', 'IF', 'REPEAT'])
/** `AS` of a package or type body header: the wrapper's `AS … END` is a nesting level of its own. */
const HEADER_OPENERS = new Set(['AS'])
const END_KINDS = new Set(['IF', 'LOOP', 'CASE', 'REPEAT'])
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
function isWordChar(ch: string): boolean { return isWordStart(ch) || (ch >= '0' && ch <= '9') || ch === '$' }

/** Words and top-level-relevant symbols with their parenthesis depth; throws on unterminated runs. */
export function tokenizeSql(profile: SqlAuthoringProfile, sql: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let depth = 0
  let i = 0
  while (i < sql.length) {
    const scan = scanLexicalRun(profile, sql, i)
    if (scan !== undefined) {
      if (!scan.closed) throw new SqlBoundaryError('Unterminated comment or literal: the statement boundaries cannot be known.', i)
      i = scan.end
      continue
    }
    const ch = sql[i]!
    if (ch === '\uFF1B') {
      throw new SqlBoundaryError('A full-width "；" is not a statement separator; switch the input method to ASCII and retry.', i)
    }
    if (ch === ';') { tokens.push({ kind: 'semi', start: i, end: i + 1, upper: ';', depth }); i += 1; continue }
    if (ch === '(') { depth += 1; i += 1; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); i += 1; continue }
    if (isWordStart(ch)) {
      let j = i + 1
      while (j < sql.length && isWordChar(sql[j]!)) j += 1
      tokens.push({ kind: 'word', start: i, end: j, upper: sql.slice(i, j).toUpperCase(), depth })
      i = j
      continue
    }
    i += 1
  }
  return tokens
}

/**
 * Statement text with its leading whitespace and batch-separator lines removed, plus the offset
 * where the text starts; `undefined` for whitespace-only text.
 */
function trimStatement(raw: string, batchSeparator: string | undefined): { readonly text: string; readonly start: number } | undefined {
  let at = 0
  const separator = batchSeparator?.toUpperCase()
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
  const routineWords = new Set((profile.routineObjectKeywords ?? []).map((word) => word.toUpperCase()))
  const ranges: SqlStatementRange[] = []
  const push = (from: number, to: number): void => {
    const trimmed = trimStatement(sql.slice(from, to), profile.batchSeparator)
    if (trimmed === undefined) return
    const start = from + trimmed.start
    ranges.push({ sql: trimmed.text, start, end: start + trimmed.text.length })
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
        const anonymous = mode === 'anonymous'
        const subprograms: { declared: boolean }[] = []
        let bodyStarted = anonymous && first.upper === 'BEGIN'
        let declaring = anonymous && first.upper === 'DECLARE'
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
            if (next !== undefined && next.kind === 'word' && END_KINDS.has(next.upper)) {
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
          if (BLOCK_OPENERS.has(word)) {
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
          if (BLOCK_OPENERS.has(token.upper)) {
            const previous = tokens[k - 1]
            if (!opensBlock(token.upper, previous)) continue
            stack.push(token.upper); opened = true; continue
          }
          // `CREATE PROCEDURE p IS BEGIN … END;` shares one END between its IS section and its block, so
          // IS/AS opens a level only inside package and type bodies.
          if (wrapper && stack.length === 0 && HEADER_OPENERS.has(token.upper)) { stack.push(token.upper); opened = true; continue }
          if (token.upper === 'END') {
            const next = tokens[k + 1]
            // `END IF` / `END LOOP` / `END CASE` / `END REPEAT` close that kind; an `IF (…)` condition
            // that was not counted leaves the stack holding BEGIN, which the final bare `END` closes.
            if (next !== undefined && next.kind === 'word' && END_KINDS.has(next.upper)) {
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
