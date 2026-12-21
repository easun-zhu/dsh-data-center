/**
 * The statement splitter (design §8; M4 round 1, D23): exact source ranges, one implementation for both
 * halves. The Host's classifier (`host/domain/sql-risk.ts`) classifies each chunk and the runner executes
 * the original slices; the browser's run scope (`client/editor/run-scope.ts`) uses the same ranges to tell
 * which statement the cursor is in and what Ctrl+Enter will run. Two splitters would drift, and the user
 * would see one statement highlighted while another one runs.
 *
 * The tokenizer is deliberately small; it is not a dialect-complete SQL parser. What it must get right is
 * where a statement ends: comments (line and block, MySQL's `-- ` and `#` rules, PostgreSQL nesting),
 * string literals and quoted identifiers, PostgreSQL dollar quotes and `E'…'`, Oracle q-quotes, routine
 * bodies (never split at an inner semicolon), Oracle's SQL*Plus `/`, and parentheses (a semicolon inside
 * them is not a terminator). Anything it cannot read with certainty throws `database/split-error`; the
 * caller never falls back to splitting on `;`.
 */
import type { SqlDialect, StringEscapes } from './categories.ts'
import { DomainError } from './errors.ts'

export interface SqlToken {
  readonly kind: 'word' | 'symbol' | 'string' | 'identifier' | 'number' | 'semicolon' | 'comment'
  readonly text: string
  readonly upper: string
  /** UTF-16 offsets into the original text, [start, end). */
  readonly start: number
  readonly end: number
  /** Parenthesis depth at this token; a `;` at depth 0 ends a statement. */
  readonly depth: number
}

/** One statement as the splitter sees it, before any classification. */
export interface SqlChunk {
  /** The chunk's tokens; never empty. */
  readonly tokens: readonly SqlToken[]
  /** UTF-16 offsets into the original text, [start, end); whitespace-trimmed, the terminator `;` excluded. */
  readonly start: number
  readonly end: number
  /**
   * A routine body (CREATE PROCEDURE / FUNCTION / PACKAGE / TRIGGER / EVENT / TYPE, an Oracle anonymous
   * block): one piece that ends at its last END, never split at an inner semicolon. The Host classifies it
   * `other`; the browser treats it as one statement.
   */
  readonly opaque: boolean
}

/** A statement's exact source range: `rawSql` is `sql.slice(start, end)`, never a re-print. */
export interface StatementRange {
  readonly rawSql: string
  readonly start: number
  readonly end: number
}

export interface SplitOptions {
  /**
   * How the server reads a backslash inside a string literal. `unknown` (the default) refuses the text the
   * moment a backslash appears inside a literal rather than guess where the literal ends.
   */
  readonly stringEscapes?: StringEscapes
}

export interface TokenizeOptions {
  /**
   * Also emit the comments the lexer skips, as `comment` tokens (the formatter re-emits them verbatim).
   * Off for splitting: a statement's range starts at its first visible character.
   */
  readonly includeComments?: boolean
}

const Q_QUOTE_PAIRS: Readonly<Record<string, string>> = Object.freeze({ '[': ']', '{': '}', '(': ')', '<': '>' })
/** Words that make a CREATE statement (or what follows it) a routine body. */
const ROUTINE_WORDS: ReadonlySet<string> = new Set(['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'EVENT', 'TYPE'])

function syntaxError(message: string, offset: number): never {
  throw new DomainError('database/split-error', message, { position: offset })
}

function isWordStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128
}

function isWordPart(code: number): boolean {
  return isWordStart(code) || (code >= 48 && code <= 57) || code === 36 || code === 35
}

/**
 * The first non-ASCII punctuation or symbol in `sql[start, end)`: the trace of an input method that was not
 * in ASCII mode (U+FF0C `，` and U+FF08 `（` are punctuation, U+FF1D `＝` and U+FF0B `＋` are math symbols,
 * U+2018 `‘` is a quote). Letters, digits and combining marks of any script are names — `订单表` is a table —
 * so only P and S count. `；` never reaches here: it is a terminator.
 */
function fullWidthMark(sql: string, start: number, end: number): { readonly char: string; readonly code: number; readonly at: number } | undefined {
  for (let at = start; at < end;) {
    const code = sql.codePointAt(at) ?? 0
    const char = String.fromCodePoint(code)
    if (code > 127 && /[\p{P}\p{S}]/u.test(char)) return { char, code, at }
    at += char.length
  }
  return undefined
}

/** `$$` or `$tag$` starting at `at`: the offset just past the closing `$`, or -1 (the `$` is then an ordinary symbol). */
function dollarDelimiterEnd(sql: string, at: number): number {
  const ascii = (code: number | undefined, from: number, to: number): boolean => code !== undefined && code >= from && code <= to
  let j = at + 1
  if (sql[j] === '$') return j + 1
  const first = sql.codePointAt(j)
  if (!ascii(first, 65, 90) && !ascii(first, 97, 122) && first !== 95) return -1
  j += 1
  while (j < sql.length) {
    const code = sql.codePointAt(j)
    if (ascii(code, 65, 90) || ascii(code, 97, 122) || ascii(code, 48, 57) || code === 95) j += 1
    else break
  }
  return sql[j] === '$' ? j + 1 : -1
}

/**
 * Lex the text into the tokens the splitter and the classifier need. Whitespace and comments are skipped,
 * so a statement's range starts at its first visible character and the Host classifies what the server
 * will see. Unterminated literals, comments and unknown escape semantics throw `database/split-error`.
 */
export function tokenize(sql: string, dialect: SqlDialect, stringEscapes: StringEscapes, options: TokenizeOptions = {}): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  let depth = 0
  const comments = options.includeComments === true

  const push = (kind: SqlToken['kind'], start: number, end: number, tokenDepth = depth): void => {
    const text = sql.slice(start, end)
    tokens.push({ kind, text, upper: text.toUpperCase(), start, end, depth: tokenDepth })
  }

  while (i < sql.length) {
    const c = sql[i]
    const next = sql[i + 1]

    if (/\s/.test(c)) {
      i += 1
      continue
    }

    const isMysqlDashComment = dialect === 'mysql' && sql[i + 2] !== undefined && /[\s\p{Cc}]/u.test(sql[i + 2])
    if ((c === '-' && next === '-' && (dialect !== 'mysql' || isMysqlDashComment)) || (c === '#' && dialect === 'mysql')) {
      const start = i
      i += 2
      while (i < sql.length && sql[i] !== '\n') i += 1
      if (comments) push('comment', start, i)
      continue
    }

    if (c === '/' && next === '*') {
      const start = i
      i += 2
      let nesting = 1
      while (i < sql.length && nesting > 0) {
        if (dialect === 'postgres' && sql[i] === '/' && sql[i + 1] === '*') {
          nesting += 1
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          nesting -= 1
          i += 2
        } else {
          i += 1
        }
      }
      if (nesting !== 0) syntaxError('Unterminated block comment.', start)
      if (comments) push('comment', start, i)
      continue
    }

    // Oracle q'<delim>...<delim>': the body may contain quotes and semicolons.
    if (dialect === 'oracle' && (c === 'q' || c === 'Q') && next === "'") {
      const start = i
      const opening = sql[i + 2]
      if (opening === undefined) syntaxError('Unterminated q-quoted string.', start)
      const closing = Q_QUOTE_PAIRS[opening] ?? opening
      const close = sql.indexOf(`${closing}'`, i + 3)
      if (close < 0) syntaxError('Unterminated q-quoted string.', start)
      i = close + 2
      push('string', start, i)
      continue
    }

    if (c === "'") {
      const start = i
      // PostgreSQL E'...' always uses backslash escapes; otherwise the
      // connection's setting decides. Unknown semantics refuse the literal.
      const previous = tokens[tokens.length - 1]
      const explicitEscape = dialect === 'postgres' && previous !== undefined
        && previous.kind === 'word' && previous.upper === 'E' && previous.end === start
      const escapes = explicitEscape || stringEscapes === 'backslash'
        ? 'backslash'
        : stringEscapes === 'unknown' ? 'unknown' : 'standard'
      i += 1
      let closed = false
      while (i < sql.length) {
        if (sql[i] === '\\') {
          if (escapes === 'backslash') {
            i += 2
            continue
          }
          if (escapes === 'unknown') {
            syntaxError(
              'String escape semantics are unknown for this connection; detect NO_BACKSLASH_ESCAPES / standard_conforming_strings first.',
              i,
            )
          }
          i += 1
          continue
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        i += 1
      }
      if (!closed) syntaxError('Unterminated string literal.', start)
      push('string', start, i)
      continue
    }

    if (c === '"' || c === '`') {
      const start = i
      const quote = c
      i += 1
      let closed = false
      while (i < sql.length) {
        if (quote === '`' && dialect === 'mysql' && sql[i] === '\\') {
          i += 2
          continue
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2
            continue
          }
          i += 1
          closed = true
          break
        }
        i += 1
      }
      if (!closed) syntaxError('Unterminated quoted identifier.', start)
      push('identifier', start, i)
      continue
    }

    if (dialect === 'postgres' && c === '$') {
      const delimiterEnd = dollarDelimiterEnd(sql, i)
      if (delimiterEnd >= 0) {
        const start = i
        const delimiter = sql.slice(i, delimiterEnd)
        const close = sql.indexOf(delimiter, delimiterEnd)
        if (close < 0) syntaxError('Unterminated dollar-quoted string.', start)
        i = close + delimiter.length
        push('string', start, i)
        continue
      }
    }

    // A full-width semicolon (U+FF1B, the Chinese input method's `；`) terminates a statement exactly like
    // `;`. Every non-ASCII code point reads as a word character below, so without this rule it glued itself to
    // the last name and the server looked for a table called `t；` (user report 2026-12-21).
    if (c === '；') {
      i += 1
      push('semicolon', i - 1, i)
      continue
    }

    if (isWordStart(c.codePointAt(0) ?? 0)) {
      const start = i
      i += 1
      while (i < sql.length && sql[i] !== '；' && isWordPart(sql.codePointAt(i) ?? 0)) i += 1
      // Full-width punctuation outside literals, quoted identifiers and comments is an input method that was
      // not in ASCII mode. The server would read it as part of a name and answer with an error that hides the
      // cause (`Unknown column '1，2'`), so the text fails closed with the character and its position instead.
      const mark = fullWidthMark(sql, start, i)
      if (mark !== undefined) {
        syntaxError(
          `Full-width punctuation "${mark.char}" (U+${mark.code.toString(16).toUpperCase()}) at offset ${mark.at}: switch the input method to ASCII, or put the text in a literal or a quoted identifier.`,
          mark.at,
        )
      }
      push('word', start, i)
      continue
    }

    if (c >= '0' && c <= '9') {
      const start = i
      i += 1
      while (i < sql.length && /[0-9A-Za-z_.]/.test(sql[i])) i += 1
      push('number', start, i)
      continue
    }

    if (c === '(') {
      depth += 1
      i += 1
      push('symbol', i - 1, i)
      continue
    }
    if (c === ')') {
      depth = Math.max(0, depth - 1)
      i += 1
      push('symbol', i - 1, i)
      continue
    }
    if (c === ';') {
      i += 1
      push('semicolon', i - 1, i)
      continue
    }

    i += 1
    push('symbol', i - 1, i)
  }

  return tokens
}

/**
 * For every token position, whether a word of `words` occurs at or after it. The splitter asks this at
 * each statement start; slicing and filtering the remainder every time made large scripts quadratic
 * (1 MB took 16 seconds, M4 round 1), so it is answered once in a single backward pass.
 */
function wordAtOrAfter(tokens: readonly SqlToken[], words: ReadonlySet<string>): Uint8Array {
  const flags = new Uint8Array(tokens.length + 1)
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const token = tokens[i]!
    flags[i] = token.kind === 'word' && words.has(token.upper) ? 1 : flags[i + 1]!
  }
  return flags
}

/**
 * Whether the statement starting at `from` is a routine body: an Oracle anonymous block (BEGIN / DECLARE),
 * or a CREATE followed — here or anywhere later in the script, as it has always been read — by a routine
 * keyword. The caller then keeps everything up to the routine's last END in one piece.
 */
function looksLikeOpaqueBlock(tokens: readonly SqlToken[], from: number, dialect: SqlDialect, routine: Uint8Array, trigger: Uint8Array): boolean {
  let first
  for (let i = from; i < tokens.length; i += 1) {
    if (tokens[i]!.kind === 'word') { first = tokens[i]!.upper; break }
  }
  if (first === undefined) return false
  if (dialect === 'oracle' && (first === 'BEGIN' || first === 'DECLARE')) return true
  if (first !== 'CREATE') return false
  return dialect === 'sqlite' ? trigger[from] === 1 : routine[from] === 1
}

/** Heuristic end of a routine body: its last END, plus one trailing semicolon. */
function opaqueEndIndex(tokens: readonly SqlToken[], from: number): number {
  let lastEnd = -1
  for (let i = from; i < tokens.length; i += 1) {
    if (tokens[i].kind === 'word' && tokens[i].upper === 'END') lastEnd = i
  }
  if (lastEnd < 0) return tokens.length - 1
  const after = tokens[lastEnd + 1]
  return after !== undefined && after.kind === 'semicolon' ? lastEnd + 1 : lastEnd
}

function trimWhitespace(sql: string, start: number, end: number): [number, number] {
  let left = start
  let right = end
  while (left < right && /\s/.test(sql[left])) left += 1
  while (right > left && /\s/.test(sql[right - 1])) right -= 1
  return [left, right]
}

/**
 * Cut the token stream into statements at depth-0 semicolons. A routine body becomes one opaque chunk
 * that ends at its last END (plus one trailing semicolon, plus Oracle's `/` on its own line) rather than
 * being cut at a semicolon inside the body. Empty and comment-only text yields nothing.
 */
export function chunkSql(sql: string, tokens: readonly SqlToken[], dialect: SqlDialect): SqlChunk[] {
  const chunks: SqlChunk[] = []
  let current: SqlToken[] = []
  let chunkStart = 0
  const routine = wordAtOrAfter(tokens, ROUTINE_WORDS)
  const trigger = dialect === 'sqlite' ? wordAtOrAfter(tokens, new Set(['TRIGGER'])) : routine
  const flush = (stop: number): void => {
    if (current.length === 0) return
    const [start, end] = trimWhitespace(sql, chunkStart, stop)
    chunks.push(Object.freeze({ tokens: current, start, end, opaque: false }))
  }

  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (current.length === 0 && looksLikeOpaqueBlock(tokens, index, dialect, routine, trigger)) {
      const last = opaqueEndIndex(tokens, index)
      const after = tokens[last + 1]
      const endIndex = after !== undefined && after.kind === 'semicolon' ? last + 1 : last
      const endToken = tokens[endIndex]
      const start = token.start
      chunks.push(Object.freeze({ tokens: tokens.slice(index, endIndex + 1), start, end: endToken.end, opaque: true }))
      index = endIndex + 1
      // Oracle's `/` on its own line terminates a PL/SQL block (the SQL*Plus convention): it is a
      // terminator of the block, not the first character of the next statement.
      const slash = tokens[index]
      if (dialect === 'oracle' && slash !== undefined && slash.kind === 'symbol' && sql[slash.start] === '/' && /\n\s*$/.test(sql.slice(endToken.end, slash.start))) {
        index += 1
      }
      current = []
      chunkStart = tokens[index]?.start ?? sql.length
      continue
    }
    if (token.kind === 'semicolon' && token.depth === 0) {
      flush(token.start)
      current = []
      chunkStart = token.end
    } else {
      current.push(token)
    }
    index += 1
  }
  flush(sql.length)
  return chunks
}

/**
 * The statements of a script as exact source ranges. Throws `database/split-error` for text whose
 * statement boundaries cannot be known with certainty; callers never fall back to splitting on `;`.
 */
export function splitStatements(sql: string, dialect: SqlDialect, options: SplitOptions = {}): StatementRange[] {
  return chunkSql(sql, tokenize(sql, dialect, options.stringEscapes ?? 'unknown'), dialect)
    .map((chunk) => Object.freeze({ rawSql: sql.slice(chunk.start, chunk.end), start: chunk.start, end: chunk.end }))
}
