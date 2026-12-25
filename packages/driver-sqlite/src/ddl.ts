/**
 * Small readers for the two SQLite DDL texts `sqlite_master.sql` gives us that no PRAGMA describes:
 * a table's constraints as written (`PRAGMA table_info` knows only column flags) and a trigger's
 * timing / event (`PRAGMA trigger_list` returns nothing on SQLite 3.53). Both walk the same token
 * stream — words, quoted identifiers, string literals, comments and punctuation with their
 * parenthesis depth — and never guess past a construct they cannot read.
 */

export interface DdlToken {
  readonly kind: 'word' | 'identifier' | 'string' | 'punct'
  /** The word / identifier / string body as written, or the punctuation character. */
  readonly value: string
  /** Upper-cased word (keywords compare through this); empty for other kinds. */
  readonly upper: string
  readonly start: number
  readonly end: number
  /** Number of `(` still open before this token. */
  readonly depth: number
}

function isWordStart(ch: string): boolean { return /[A-Za-z_]/.test(ch) }
function isWordChar(ch: string | undefined): boolean { return ch !== undefined && /[A-Za-z0-9_$]/.test(ch) }

/** Tokens of a DDL text, comments and whitespace skipped. */
export function ddlTokens(sql: string): DdlToken[] {
  const tokens: DdlToken[] = []
  let depth = 0
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    if (/\s/.test(ch)) { i += 1; continue }
    // Comments: `--` to end of line, `/* … */` (not nested in SQLite).
    if (sql.startsWith('--', i)) { const eol = sql.indexOf('\n', i); i = eol < 0 ? sql.length : eol + 1; continue }
    if (sql.startsWith('/*', i)) { const end = sql.indexOf('*/', i + 2); i = end < 0 ? sql.length : end + 2; continue }
    const start = i
    if (ch === "'" || ch === '"' || ch === '`') {
      // A string literal (single quotes) or a quoted identifier; the quote is doubled inside.
      let body = ''
      i += 1
      for (;;) {
        if (i >= sql.length) break
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) { body += ch; i += 2; continue }
          i += 1
          break
        }
        body += sql[i]!
        i += 1
      }
      tokens.push({ kind: ch === "'" ? 'string' : 'identifier', value: body, upper: '', start, end: i, depth })
      continue
    }
    if (ch === '[') {
      const end = sql.indexOf(']', i + 1)
      const stop = end < 0 ? sql.length : end
      const body = sql.slice(i + 1, stop)
      tokens.push({ kind: 'identifier', value: body, upper: '', start, end: stop < sql.length ? stop + 1 : stop, depth })
      i = stop < sql.length ? stop + 1 : stop
      continue
    }
    if (ch === '(') { tokens.push({ kind: 'punct', value: '(', upper: '', start, end: i + 1, depth }); depth += 1; i += 1; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); tokens.push({ kind: 'punct', value: ')', upper: '', start, end: i + 1, depth }); i += 1; continue }
    if (isWordStart(ch)) {
      let j = i + 1
      while (j < sql.length && isWordChar(sql[j])) j += 1
      const word = sql.slice(i, j)
      tokens.push({ kind: 'word', value: word, upper: word.toUpperCase(), start, end: j, depth })
      i = j
      continue
    }
    tokens.push({ kind: 'punct', value: ch, upper: '', start, end: i + 1, depth })
    i += 1
  }
  return tokens
}

/** The token is the bare word `word` (` ASC`, never a quoted identifier named like it). */
function isWord(token: DdlToken | undefined, word: string): boolean { return token?.kind === 'word' && token.upper === word }

/** An identifier's name as SQLite spells it (bare words and quoted identifiers keep their case). */
function nameOf(token: DdlToken): string {
  return token.value
}

/** Whether a name token (bare word or quoted identifier) is `name`, compared the SQLite way (ASCII case-insensitive). */
function names(token: DdlToken | undefined, name: string): boolean {
  return token !== undefined && token.kind !== 'string' && token.kind !== 'punct' && token.value.toUpperCase() === name.toUpperCase()
}

/** Index of the `)` closing the `(` at `open`, or -1 when the parenthesis never closes. */
function matchingClose(tokens: readonly DdlToken[], open: number): number {
  const want = tokens[open]!.depth
  for (let k = open + 1; k < tokens.length; k += 1) {
    if (tokens[k]!.kind === 'punct' && tokens[k]!.value === ')' && tokens[k]!.depth === want) return k
  }
  return -1
}

/** Index of a token inside the flat token list (segments hold references to the same token objects). */
function indexOf(tokens: readonly DdlToken[], token: DdlToken): number {
  for (let k = 0; k < tokens.length; k += 1) if (tokens[k] === token) return k
  return -1
}

/** The parenthesised body of `CREATE TABLE … ( … )`, split at the top-level commas; `undefined` for `AS SELECT` / virtual tables. */
function tableColumnList(tokens: readonly DdlToken[]): DdlToken[][] | undefined {
  const open = tokens.findIndex((token) => token.kind === 'punct' && token.value === '(' && token.depth === 0)
  if (open < 0) return undefined
  const close = matchingClose(tokens, open)
  if (close < 0) return undefined
  const segments: DdlToken[][] = []
  let current: DdlToken[] = []
  const bodyDepth = tokens[open]!.depth + 1
  for (let k = open + 1; k < close; k += 1) {
    const token = tokens[k]!
    if (token.kind === 'punct' && token.value === ',' && token.depth === bodyDepth) { segments.push(current); current = []; continue }
    current.push(token)
  }
  segments.push(current)
  return segments.filter((segment) => segment.length > 0)
}

export interface CheckConstraintText { readonly name: string; readonly expression: string }

const TABLE_CONSTRAINT_HEADS = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN'])

/** A segment is a table constraint when it starts with a constraint keyword (a column definition starts with a name). */
function isTableConstraint(segment: readonly DdlToken[]): boolean {
  const head = segment[0]
  return head !== undefined && head.kind === 'word' && TABLE_CONSTRAINT_HEADS.has(head.upper)
}

/**
 * Table-level CHECK constraints of a `CREATE TABLE` text, in declaration order. SQLite gives a
 * CHECK no name unless `CONSTRAINT <name> CHECK (…)` spelled one; unnamed ones take their
 * ordinal (`check_1`, `check_2`, …). Column-level CHECKs belong to their column definition and
 * are not listed.
 */
export function tableCheckConstraints(sql: string): CheckConstraintText[] {
  const tokens = ddlTokens(sql)
  const segments = tableColumnList(tokens)
  if (segments === undefined) return []
  const checks: CheckConstraintText[] = []
  let ordinal = 0
  for (const segment of segments) {
    for (let at = 0; at < segment.length; at += 1) {
      if (!isWord(segment[at], 'CHECK')) continue
      const open = segment[at + 1]
      if (open === undefined || open.kind !== 'punct' || open.value !== '(' || open.depth !== segment[at]!.depth) continue
      const close = matchingClose(tokens, indexOf(tokens, open))
      if (close < 0) continue
      let name: string | undefined
      if (at >= 2 && isWord(segment[at - 2], 'CONSTRAINT')) {
        const declared = segment[at - 1]
        if (declared !== undefined && declared.kind !== 'string' && declared.kind !== 'punct') name = nameOf(declared)
      }
      ordinal += 1
      checks.push({ name: name ?? `check_${ordinal}`, expression: sql.slice(open.end, tokens[close]!.start).trim() })
    }
  }
  return checks
}

/**
 * Whether the table's single-column PRIMARY KEY is declared `DESC`, which in SQLite makes an
 * `INTEGER PRIMARY KEY` a real (auto-indexed) key instead of an alias of the rowid. Read from the
 * column definition (`id INTEGER PRIMARY KEY DESC`) and the table-level form (`PRIMARY KEY(id DESC)`).
 */
export function primaryKeyIsDescending(sql: string, pkColumn: string): boolean {
  const tokens = ddlTokens(sql)
  const segments = tableColumnList(tokens)
  if (segments === undefined) return false
  for (const segment of segments) {
    const head = segment[0]
    if (head === undefined) continue
    // A table-level PRIMARY KEY (with or without DESC) does not cancel the rowid alias; neither
    // does a named table constraint. Only the inline column constraint can trigger the exception.
    if (isTableConstraint(segment)) continue
    if (!names(head, pkColumn)) continue
    const key = segment.findIndex((token, at) => at > 0 && isWord(token, 'KEY') && isWord(segment[at - 1], 'PRIMARY'))
    if (key >= 0) return isWord(segment[key + 1], 'DESC')
  }
  return false
}

/**
 * The parenthesised key terms of a `CREATE INDEX` DDL, in key order. SQLite's pragma_index_xinfo
 * reports `name = NULL` for expression keys; this recovers the expression text so the catalog can
 * keep every key position visible (ordinary column keys simply use the xinfo name instead).
 */
export function indexKeyTerms(sql: string): string[] {
  const tokens = ddlTokens(sql)
  const on = tokens.findIndex((token) => isWord(token, 'ON') && token.depth === 0)
  if (on < 0) return []
  const open = tokens.findIndex((token, at) => at > on && token.kind === 'punct' && token.value === '(' && token.depth === 0)
  if (open < 0) return []
  const close = matchingClose(tokens, open)
  if (close < 0) return []
  const terms: string[] = []
  const segmentDepth = tokens[open]!.depth + 1
  let from = open + 1
  for (let at = open + 1; at <= close; at += 1) {
    const token = tokens[at]
    if (at === close || (token?.kind === 'punct' && token.value === ',' && token.depth === segmentDepth)) {
      if (at > from) terms.push(sql.slice(tokens[from]!.start, tokens[at - 1]!.end).trim())
      from = at + 1
    }
  }
  return terms
}

export interface TriggerHeader { readonly timing: string; readonly event: string }

/**
 * Timing and event of a `CREATE TRIGGER` text: `CREATE [TEMP] TRIGGER [IF NOT EXISTS] name
 * [BEFORE | AFTER | INSTEAD OF] [DELETE | INSERT | UPDATE [OF cols]] ON table …`. A trigger
 * without a timing word fires BEFORE the row changes (SQLite's undocumented default).
 */
export function triggerHeader(sql: string): TriggerHeader | undefined {
  const tokens = ddlTokens(sql)
  let at = 0
  if (!isWord(tokens[at], 'CREATE')) return undefined
  at += 1
  if (isWord(tokens[at], 'TEMP') || isWord(tokens[at], 'TEMPORARY')) at += 1
  if (!isWord(tokens[at], 'TRIGGER')) return undefined
  at += 1
  if (isWord(tokens[at], 'IF')) {
    if (!isWord(tokens[at + 1], 'NOT') || !isWord(tokens[at + 2], 'EXISTS')) return undefined
    at += 3
  }
  // The name is one word, optionally `schema.name` (a trigger may even be called `before`); the
  // timing follows it, and SQLite defaults to BEFORE when none is written.
  let timing = 'BEFORE'
  const nameToken = tokens[at]
  if (nameToken === undefined || nameToken.kind === 'punct' || nameToken.kind === 'string') return undefined
  at += tokens[at + 1]?.kind === 'punct' && tokens[at + 1]?.value === '.' ? 3 : 1
  if (isWord(tokens[at], 'BEFORE') || isWord(tokens[at], 'AFTER')) { timing = tokens[at]!.upper; at += 1 }
  else if (isWord(tokens[at], 'INSTEAD') && isWord(tokens[at + 1], 'OF')) { timing = 'INSTEAD OF'; at += 2 }
  const eventToken = tokens[at]
  if (eventToken === undefined || eventToken.kind !== 'word') return undefined
  if (eventToken.upper === 'DELETE' || eventToken.upper === 'INSERT') return { timing, event: eventToken.upper }
  if (eventToken.upper !== 'UPDATE') return undefined
  if (!isWord(tokens[at + 1], 'OF')) return { timing, event: 'UPDATE' }
  const columns: string[] = []
  for (let k = at + 2; k < tokens.length && !isWord(tokens[k], 'ON'); k += 1) {
    const token = tokens[k]!
    if (token.kind === 'identifier' || token.kind === 'word') columns.push(token.value)
  }
  return { timing, event: `UPDATE OF ${columns.join(', ')}` }
}
