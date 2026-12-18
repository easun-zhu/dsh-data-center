import { DomainError } from './errors.ts'

export type SqlDialect = 'mysql' | 'postgres' | 'sqlite' | 'oracle'

/**
 * How the server reads a backslash inside a string literal. This is a
 * connection-level fact, not a dialect constant: MySQL flips on
 * NO_BACKSLASH_ESCAPES, PostgreSQL on standard_conforming_strings. Guessing
 * wrong in either direction can hide or invent a statement, so `unknown`
 * (the default) fails closed the moment a backslash appears inside a literal.
 * Adapters detect the server setting and pass the real value.
 */
export type StringEscapes = 'backslash' | 'standard' | 'unknown'

export type SqlCategory =
  | 'read'
  | 'insert'
  | 'update'
  | 'delete'
  | 'create'
  | 'alter'
  | 'drop'
  | 'grant'
  | 'call'
  | 'maintain'
  | 'other'
  | 'transaction-control'

export interface AnalyzedStatement {
  /** Exact source slice this analysis covers. Execute only this slice, never a re-print. */
  readonly rawSql: string
  /** UTF-16 offsets into the original input, [start, end). */
  readonly start: number
  readonly end: number
  readonly categories: readonly SqlCategory[]
  /** A conservative hint. It is not an authorization result. */
  readonly noWhere: boolean
  /** The statement takes row locks (FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE) without writing. */
  readonly locks: boolean
  /** True when EXPLAIN actually executes the inner statement. */
  readonly explainAnalyzes: boolean
}

export interface AnalyzeOptions {
  readonly stringEscapes?: StringEscapes
}

interface Token {
  readonly kind: 'word' | 'symbol' | 'string' | 'identifier' | 'number' | 'semicolon'
  readonly text: string
  readonly upper: string
  readonly start: number
  readonly end: number
  readonly depth: number
}

const OBVIOUS_WRITES: Readonly<Record<string, SqlCategory>> = Object.freeze({
  INSERT: 'insert',
  UPDATE: 'update',
  DELETE: 'delete',
  MERGE: 'update',
  TRUNCATE: 'drop',
  CREATE: 'create',
  ALTER: 'alter',
  DROP: 'drop',
  RENAME: 'alter',
  GRANT: 'grant',
  REVOKE: 'grant',
  CALL: 'call',
  EXEC: 'call',
  EXECUTE: 'call',
  DO: 'call',
  SET: 'maintain',
  RESET: 'maintain',
  VACUUM: 'maintain',
  ANALYZE: 'maintain',
  REINDEX: 'maintain',
  CLUSTER: 'maintain',
  REFRESH: 'maintain',
  LOCK: 'maintain',
  PRAGMA: 'maintain',
  ATTACH: 'maintain',
  DETACH: 'maintain',
  OPTIMIZE: 'maintain',
  REPAIR: 'maintain',
  BEGIN: 'transaction-control',
  START: 'transaction-control',
  COMMIT: 'transaction-control',
  ROLLBACK: 'transaction-control',
  SAVEPOINT: 'transaction-control',
  RELEASE: 'transaction-control',
})

const READ_LEADS = new Set(['SELECT', 'VALUES', 'TABLE', 'SHOW', 'DESCRIBE', 'DESC'])

// Words that can introduce data-modifying clauses inside WITH or SELECT ...
// ON CONFLICT. Syntax words such as SET or DO are deliberately not scanned:
// they are normal parts of an UPDATE / INSERT and are not separate operations.
const DML_WORDS: Readonly<Record<string, SqlCategory>> = Object.freeze({
  INSERT: 'insert',
  UPDATE: 'update',
  DELETE: 'delete',
  MERGE: 'update',
  TRUNCATE: 'drop',
})

const Q_QUOTE_PAIRS: Readonly<Record<string, string>> = Object.freeze({ '[': ']', '{': '}', '(': ')', '<': '>' })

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
 * Deliberately small lexical guard used by the preflight contract tests. It is
 * not yet a dialect-complete SQL parser: full PL/SQL and vendor grammar belong
 * to the dialect adapters. Unknown syntax must land in `other`, never `read`.
 */
function tokenize(sql: string, dialect: SqlDialect, stringEscapes: StringEscapes): Token[] {
  const tokens: Token[] = []
  let i = 0
  let depth = 0

  const push = (kind: Token['kind'], start: number, end: number, tokenDepth = depth): void => {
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
      i += 2
      while (i < sql.length && sql[i] !== '\n') i += 1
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
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (match) {
        const start = i
        const delimiter = match[0]
        const close = sql.indexOf(delimiter, i + delimiter.length)
        if (close < 0) syntaxError('Unterminated dollar-quoted string.', start)
        i = close + delimiter.length
        push('string', start, i)
        continue
      }
    }

    if (isWordStart(c.codePointAt(0) ?? 0)) {
      const start = i
      i += 1
      while (i < sql.length && isWordPart(sql.codePointAt(i) ?? 0)) i += 1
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

function looksLikeOpaqueBlock(tokens: readonly Token[], dialect: SqlDialect): boolean {
  const words = tokens.filter((t) => t.kind === 'word').map((t) => t.upper)
  if (dialect === 'oracle') {
    if (words[0] === 'BEGIN' || words[0] === 'DECLARE') return true
  }
  if (dialect === 'sqlite') {
    return words[0] === 'CREATE' && words.includes('TRIGGER')
  }
  return words[0] === 'CREATE' && words.some((w) => (
    ['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'EVENT', 'TYPE'].includes(w)
  ))
}

/** Heuristic end of a routine body: its last END, plus one trailing semicolon. */
function opaqueEndIndex(tokens: readonly Token[], from: number): number {
  let lastEnd = -1
  for (let i = from; i < tokens.length; i += 1) {
    if (tokens[i].kind === 'word' && tokens[i].upper === 'END') lastEnd = i
  }
  if (lastEnd < 0) return tokens.length - 1
  const after = tokens[lastEnd + 1]
  return after !== undefined && after.kind === 'semicolon' ? lastEnd + 1 : lastEnd
}

function uniqueCategories(categories: readonly SqlCategory[]): SqlCategory[] {
  return [...new Set(categories)]
}

function dmlWrites(tokens: readonly Token[]): SqlCategory[] {
  const found: SqlCategory[] = []
  const recent: string[] = []
  for (const token of tokens) {
    if (token.kind !== 'word') {
      if (token.kind === 'string' || token.kind === 'identifier') recent.length = 0
      continue
    }
    // "FOR UPDATE" / "FOR NO KEY UPDATE" are locking clauses, not data modifications.
    const inForClause = recent[recent.length - 1] === 'FOR'
      || (recent[recent.length - 1] === 'KEY' && recent[recent.length - 2] === 'NO' && recent[recent.length - 3] === 'FOR')
    if (!(token.upper === 'UPDATE' && inForClause)) {
      const category = DML_WORDS[token.upper]
      if (category) found.push(category)
    }
    recent.push(token.upper)
    if (recent.length > 4) recent.shift()
  }
  return uniqueCategories(found)
}

/** FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE anywhere in the statement. */
function hasLockingClause(tokens: readonly Token[]): boolean {
  const words = tokens.filter((t) => t.kind === 'word').map((t) => t.upper)
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === 'FOR' && (words[i + 1] === 'UPDATE' || words[i + 1] === 'SHARE')) return true
    if (words[i] === 'FOR' && words[i + 1] === 'NO' && words[i + 2] === 'KEY' && words[i + 3] === 'UPDATE') return true
    if (words[i] === 'LOCK' && words.slice(i + 1, i + 4).includes('SHARE')) return true
  }
  return false
}

function explainInner(tokens: readonly Token[]): { inner: readonly Token[]; analyzes: boolean } {
  let i = 1
  let analyzes = false
  if (tokens[i]?.kind === 'word' && tokens[i].upper === 'ANALYZE') {
    analyzes = true
    i += 1
  } else if (tokens[i]?.kind === 'symbol' && tokens[i].text === '(') {
    const openDepth = tokens[i].depth
    i += 1
    for (; i < tokens.length; i += 1) {
      if (tokens[i].kind === 'symbol' && tokens[i].text === ')' && tokens[i].depth === openDepth - 1) {
        i += 1
        break
      }
      if (tokens[i].kind === 'word' && tokens[i].upper === 'ANALYZE') analyzes = true
    }
  }
  return { inner: tokens.slice(i), analyzes }
}

function classifyTokens(tokens: readonly Token[], dialect: SqlDialect): Omit<AnalyzedStatement, 'rawSql' | 'start' | 'end'> {
  const words = tokens.filter((t) => t.kind === 'word')
  const first = words[0]?.upper
  const locks = hasLockingClause(tokens)
  if (first === 'EXPLAIN') {
    const { inner, analyzes } = explainInner(tokens)
    if (!analyzes) {
      return { categories: ['read'], noWhere: false, locks: false, explainAnalyzes: false }
    }
    const classified = classifyTokens(inner, dialect)
    return { ...classified, explainAnalyzes: true }
  }

  if (first === 'WITH') {
    const writes = dmlWrites(tokens)
    const hasInto = words.some((w) => w.upper === 'INTO')
    if (writes.length === 0) {
      if (hasInto) return { categories: ['other'], noWhere: false, locks, explainAnalyzes: false }
      return { categories: ['read'], noWhere: false, locks, explainAnalyzes: false }
    }
    // CTE attribution is grammar work. Until then, always request confirmation
    // for a write hidden in WITH, regardless of WHERE inside the CTE.
    return { categories: writes, noWhere: true, locks, explainAnalyzes: false }
  }

  if (first && READ_LEADS.has(first)) {
    const writes = dmlWrites(tokens)
    const hasInto = words.some((w) => w.upper === 'INTO')
    const categories = hasInto ? uniqueCategories([...writes, 'other']) : uniqueCategories(writes)
    return {
      categories: categories.length > 0 ? categories : ['read'],
      noWhere: false,
      locks: locks && !hasInto,
      explainAnalyzes: false,
    }
  }

  if (first === 'REPLACE' || (first && OBVIOUS_WRITES[first])) {
    // REPLACE is DELETE + INSERT; both switches must be on.
    const lead: readonly SqlCategory[] = first === 'REPLACE' ? ['delete', 'insert'] : [OBVIOUS_WRITES[first as keyof typeof OBVIOUS_WRITES]]
    const categories = uniqueCategories([...lead, ...dmlWrites(tokens)])
    const isUpdateLike = first === 'UPDATE' || first === 'DELETE' || first === 'MERGE'
    const hasTopLevelWhere = tokens.some((t) => t.kind === 'word' && t.upper === 'WHERE' && t.depth === 0)
    return {
      categories,
      noWhere: isUpdateLike ? !hasTopLevelWhere : false,
      locks: false,
      explainAnalyzes: false,
    }
  }

  // Unknown grammar is never optimistically considered read-only.
  return { categories: ['other'], noWhere: false, locks: false, explainAnalyzes: false }
}

function analyzeSegment(
  sql: string,
  tokens: readonly Token[],
  dialect: SqlDialect,
  start: number,
  end: number,
): AnalyzedStatement {
  const rawSql = sql.slice(start, end)
  return Object.freeze({ rawSql, start, end, ...classifyTokens(tokens, dialect) })
}

function trimWhitespace(sql: string, start: number, end: number): [number, number] {
  let left = start
  let right = end
  while (left < right && /\s/.test(sql[left])) left += 1
  while (right > left && /\s/.test(sql[right - 1])) right -= 1
  return [left, right]
}

/**
 * Split into exact source ranges and classify each range conservatively.
 * Unsupported block grammars become one `other` statement (ending at the
 * routine's last END) rather than being split at an unsafe inner semicolon.
 */
export function analyzeSql(sql: string, dialect: SqlDialect, options: AnalyzeOptions = {}): AnalyzedStatement[] {
  const tokens = tokenize(sql, dialect, options.stringEscapes ?? 'unknown')
  if (tokens.length === 0) return []

  const statements: AnalyzedStatement[] = []
  let current: Token[] = []
  let chunkStart = 0
  const flush = (stop: number): void => {
    if (current.length === 0) return
    const [start, end] = trimWhitespace(sql, chunkStart, stop)
    statements.push(analyzeSegment(sql, current, dialect, start, end))
  }

  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (current.length === 0 && looksLikeOpaqueBlock(tokens.slice(index), dialect)) {
      const last = opaqueEndIndex(tokens, index)
      const after = tokens[last + 1]
      const endIndex = after !== undefined && after.kind === 'semicolon' ? last + 1 : last
      const endToken = tokens[endIndex]
      const start = token.start
      statements.push(Object.freeze({
        rawSql: sql.slice(start, endToken.end),
        start,
        end: endToken.end,
        categories: ['other'],
        noWhere: false,
        locks: false,
        explainAnalyzes: false,
      }))
      index = endIndex + 1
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
  return statements
}

export function assertNoRawTransactionControl(statements: readonly AnalyzedStatement[]): void {
  const bad = statements.find((s) => s.categories.includes('transaction-control'))
  if (bad) {
    throw new DomainError(
      'database/invalid-request',
      'Use the managed transaction controls instead of sending BEGIN/COMMIT/ROLLBACK through the normal run path.',
      { field: 'sql', position: bad.start },
    )
  }
}
