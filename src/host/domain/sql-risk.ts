import { DomainError, chunkSql, tokenize, type SqlCategory, type SqlDialect, type SqlToken, type StringEscapes } from '../../shared/index.ts'

// The category vocabulary is shared with the browser half; this module owns the classifier. Where a
// statement ends is the splitter's job (`shared/sql-split.ts`, M4 round 1): the Host and the browser's run
// scope read the same boundaries, so what the user sees highlighted is what runs.
export type { SqlCategory, SqlDialect, StringEscapes } from '../../shared/index.ts'
export type { SqlToken }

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
  KILL: 'maintain',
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

function uniqueCategories(categories: readonly SqlCategory[]): SqlCategory[] {
  return [...new Set(categories)]
}

function dmlWrites(tokens: readonly SqlToken[]): SqlCategory[] {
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
function hasLockingClause(tokens: readonly SqlToken[]): boolean {
  const words = tokens.filter((t) => t.kind === 'word').map((t) => t.upper)
  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === 'FOR' && (words[i + 1] === 'UPDATE' || words[i + 1] === 'SHARE')) return true
    if (words[i] === 'FOR' && words[i + 1] === 'NO' && words[i + 2] === 'KEY' && words[i + 3] === 'UPDATE') return true
    if (words[i] === 'LOCK' && words.slice(i + 1, i + 4).includes('SHARE')) return true
  }
  return false
}

function explainInner(tokens: readonly SqlToken[]): { inner: readonly SqlToken[]; analyzes: boolean } {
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

function classifyTokens(tokens: readonly SqlToken[], dialect: SqlDialect): Omit<AnalyzedStatement, 'rawSql' | 'start' | 'end'> {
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

/**
 * Split into exact source ranges (the shared splitter) and classify each range conservatively.
 * A routine body becomes one `other` statement (ending at the routine's last END) rather than being
 * classified by the statements inside it.
 */
export function analyzeSql(sql: string, dialect: SqlDialect, options: AnalyzeOptions = {}): AnalyzedStatement[] {
  const tokens = tokenize(sql, dialect, options.stringEscapes ?? 'unknown')
  return chunkSql(sql, tokens, dialect).map((chunk) => {
    const rawSql = sql.slice(chunk.start, chunk.end)
    if (chunk.opaque) {
      return Object.freeze({ rawSql, start: chunk.start, end: chunk.end, categories: ['other' as const], noWhere: false, locks: false, explainAnalyzes: false })
    }
    return Object.freeze({ rawSql, start: chunk.start, end: chunk.end, ...classifyTokens(chunk.tokens, dialect) })
  })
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
