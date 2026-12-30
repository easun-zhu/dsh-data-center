/**
 * Dialects and lexical profiles of the JDBC presets (design §6.6): what the *user* writes stays the
 * product's dialect — `$1` for PostgreSQL, `:name` for Oracle, `?` elsewhere — and the session
 * rewrites what JDBC cannot take (`$n` → `?` for pgjdbc) right before sending. The generic depth
 * spells ANSI SQL; the presets that reuse a native pack's knowledge swap in that pack's dialect
 * once the facet adapters are attached.
 */
import type { DialectRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { quoteIdentifier as sdkQuoteIdentifier, skipLeadingTrivia, withSqlLexicalOverrides } from '@dsh-data-center/driver-sdk/runtime'
import { scanLexicalRun } from '@dsh-data-center/driver-sdk/sql'
import type { CellValue, ObjectRef, SqlAuthoringProfile, StatementCategory } from '@dsh-data-center/driver-sdk/wire'
import { dataError } from './errors.ts'
import type { JdbcPreset } from './presets.ts'
import { postgresDialect, postgresAuthoring } from '@dsh-data-center/driver-postgres/knowledge'
import { oracleDialect, oracleAuthoring } from '@dsh-data-center/database-kit/oracle'
import { dialectForSqlMode, mysqlDialect, mysqlAuthoring } from '@dsh-data-center/database-kit/mysql-knowledge'

const CATEGORIES: Readonly<Record<string, StatementCategory>> = {
  SELECT: 'read', VALUES: 'read', TABLE: 'read', SHOW: 'read', DESCRIBE: 'read', DESC: 'read', WITH: 'read', EXPLAIN: 'explain',
  INSERT: 'insert', REPLACE: 'insert', MERGE: 'insert', UPDATE: 'update', DELETE: 'delete',
  CREATE: 'create', ALTER: 'alter', DROP: 'drop', TRUNCATE: 'maintain', RENAME: 'alter',
  GRANT: 'grant', REVOKE: 'grant', CALL: 'call', EXEC: 'call', EXECUTE: 'call', DO: 'call', BEGIN: 'transaction', DECLARE: 'call',
  COMMIT: 'transaction', ROLLBACK: 'transaction', SAVEPOINT: 'transaction', RELEASE: 'transaction', SET: 'maintain', USE: 'maintain',
  ANALYZE: 'maintain', VACUUM: 'maintain', COMMENT: 'maintain', LOCK: 'maintain', FLASHBACK: 'maintain', PURGE: 'maintain',
}

const KEYWORDS = [
  'ADD', 'ALL', 'ALTER', 'AND', 'AS', 'ASC', 'BETWEEN', 'BY', 'CASE', 'CAST', 'COLUMN', 'CONSTRAINT', 'CREATE', 'CROSS', 'CURRENT_DATE',
  'CURRENT_TIMESTAMP', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT', 'DROP', 'ELSE', 'END', 'EXCEPT', 'EXISTS', 'FETCH', 'FOR', 'FOREIGN',
  'FROM', 'FULL', 'GROUP', 'HAVING', 'IN', 'INDEX', 'INNER', 'INSERT', 'INTERSECT', 'INTO', 'IS', 'JOIN', 'KEY', 'LEFT', 'LIKE', 'LIMIT',
  'NATURAL', 'NOT', 'NULL', 'OFFSET', 'ON', 'OR', 'ORDER', 'OUTER', 'PRIMARY', 'REFERENCES', 'RIGHT', 'SELECT', 'SET', 'TABLE', 'THEN',
  'UNION', 'UNIQUE', 'UPDATE', 'USING', 'VALUES', 'WHEN', 'WHERE', 'WITH',
]

const ANSI: SqlAuthoringProfile = {
  version: 2,
  editorLanguageId: 'sql',
  identifierQuote: '"',
  identifierFolding: 'upper',
  identifierExtraChars: '',
  identifierLeadingUnderscore: true,
  stringQuote: "'",
  extraStringQuotes: [],
  stringEscape: 'standard',
  escapeStringPrefixes: [],
  lineComments: ['--'],
  lineCommentRequiresWhitespace: false,
  blockComments: [{ start: '/*', end: '*/', nested: false }],
  executableComments: [],
  supportsDollarQuote: false,
  batchTerminator: '',
  blockOpeners: ['BEGIN', 'CASE'],
  statementCategories: CATEGORIES,
  lockingReadPatterns: [],
  writingReadPatterns: [],
  implicitCommitKeywords: [],
  keywords: KEYWORDS,
  reservedKeywords: KEYWORDS,
  literals: {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'iso-8601', jsonLiteral: 'text',
  },
}

export interface MysqlLexicalMode {
  readonly stringEscape: 'backslash' | 'standard'
  readonly ansiQuotes: boolean
}

/** The two MySQL `sql_mode` flags that change SQL tokenisation. */
export function mysqlLexicalMode(sqlMode: string): MysqlLexicalMode {
  const flags = sqlMode.split(',').map((flag) => flag.trim().toUpperCase())
  return {
    stringEscape: flags.includes('NO_BACKSLASH_ESCAPES') ? 'standard' : 'backslash',
    ansiQuotes: flags.includes('ANSI_QUOTES'),
  }
}

/** The lexical profile of a preset; `generic` is ANSI and MySQL follows the live `sql_mode`. */
export function authoringOf(preset: JdbcPreset, mysqlSqlMode?: string): SqlAuthoringProfile {
  // A preset that reuses a native pack takes that pack's profile verbatim, so the editor lexes
  // a JDBC connection exactly like the native one. MySQL is the one profile whose quote and
  // escape meaning is mutable per session, so callers must pass the value read from that session.
  if (preset.reuse === 'postgres') return postgresAuthoring
  if (preset.reuse === 'oracle') return oracleAuthoring
  if (preset.reuse === 'mysql') {
    if (mysqlSqlMode === undefined) return mysqlAuthoring
    const mode = mysqlLexicalMode(mysqlSqlMode)
    return withSqlLexicalOverrides(mysqlAuthoring, {
      stringEscape: mode.stringEscape,
      extraStringQuotes: mode.ansiQuotes ? [] : mysqlAuthoring.extraStringQuotes,
    })
  }
  return ANSI
}

function literalString(text: string, preset: JdbcPreset): string {
  const escaped = preset.id === 'mysql' ? text.replaceAll('\\', '\\\\').replaceAll("'", "\\'") : text.replaceAll("'", "''")
  return `'${escaped}'`
}

function hexOf(base64: string): string { return Buffer.from(base64, 'base64').toString('hex').toUpperCase() }

/**
 * OceanBase Oracle mode speaks Oracle's SQL literal and quoting rules, but OceanBase Connector/J's
 * prepared statements use positional `?` markers (the bridge binds parameters by position).
 */
export const oceanbaseOracleDialect: DialectRuntime = {
  quoteIdentifier: oracleDialect.quoteIdentifier,
  qualify: oracleDialect.qualify,
  placeholder: () => '?',
  literal: oracleDialect.literal,
}

/** The dialect the session exposes: the preset's quoting and placeholders, with literals spelled the product's way. */
export function dialectFor(preset: JdbcPreset, mysqlSqlMode?: string): DialectRuntime {
  if (preset.reuse === 'postgres') return postgresDialect
  if (preset.reuse === 'oracle') return preset.id === 'oceanbase-oracle' ? oceanbaseOracleDialect : oracleDialect
  if (preset.reuse === 'mysql') return mysqlSqlMode === undefined ? mysqlDialect : dialectForSqlMode(mysqlSqlMode)
  const quote = '"'
  return {
    quoteIdentifier: (name) => sdkQuoteIdentifier(name, quote),
    qualify: (ref: ObjectRef) => [...ref.namespace, ref.name].map((part) => sdkQuoteIdentifier(part, quote)).join('.'),
    placeholder: (index) => preset.placeholders === '$n' ? `$${index}` : preset.placeholders === ':name' ? `:dc_p${index}` : '?',
    literal: (value: CellValue): string | undefined => {
      switch (value.kind) {
        case 'null': return 'NULL'
        case 'bool': return preset.id === 'mysql' || preset.id === 'oracle' ? (value.value ? '1' : '0') : value.value ? 'TRUE' : 'FALSE'
        case 'number': return Number.isFinite(value.value) ? String(value.value) : undefined
        case 'int64': return value.value
        case 'decimal': return value.value
        case 'text': return literalString(value.truncated === true ? value.value : value.value, preset)
        case 'temporal': return literalString(value.value, preset)
        case 'json': return preset.id === 'postgresql' ? `${literalString(value.raw, preset)}::jsonb` : literalString(value.raw, preset)
        case 'bytes': return preset.id === 'oracle' ? `HEXTORAW('${hexOf(value.base64)}')` : preset.id === 'postgresql' ? `'\\x${hexOf(value.base64)}'::bytea` : `X'${hexOf(value.base64)}'`
        case 'array': return `${literalString(JSON.stringify(value.value), preset)}::jsonb`
        default: return undefined
      }
    },
  }
}

/** The leading keyword of a statement (`WITH … INSERT` is INSERT): used for command tags and implicit-commit tracking. */
export function leadingKeywordOf(sql: string): string {
  const start = skipLeadingTrivia(sql, authoringOf({ id: 'generic' } as JdbcPreset))
  const match = /^\*?\s*([A-Za-z]+)/.exec(sql.slice(start))
  return match === null ? '' : match[1]!.toUpperCase()
}

/** One PostgreSQL `$n` placeholder → `?` rewrite: the text plus the parameter numbers in appearance order. */
function rewritePlaceholders(sql: string): { readonly sql: string; readonly order: readonly number[] } {
  let out = ''
  let index = 0
  const n = sql.length
  const order: number[] = []
  while (index < n) {
    // Use the same PostgreSQL profile as Host statement splitting: E'…' strings (including
    // backslash-escaped quotes), nested block comments, dollar quotes and quoted identifiers are
    // opaque lexical runs and can never contain a bind placeholder.
    const lexical = scanLexicalRun(postgresAuthoring, sql, index)
    if (lexical !== undefined) {
      const end = Math.max(index + 1, lexical.end)
      out += sql.slice(index, end)
      index = end
      continue
    }
    const ch = sql[index]!
    const parameter = /^\$(\d+)/.exec(sql.slice(index))
    if (parameter !== null && !/[A-Za-z_0-9$]/.test(sql[index + parameter[0].length] ?? '')) {
      out += '?'
      order.push(Number(parameter[1]))
      index += parameter[0].length
      continue
    }
    out += ch
    index += 1
  }
  return { sql: out, order }
}

/**
 * What reaches JDBC: pgjdbc takes `?` only, so `$1`, `$2`… outside strings, comments, quoted
 * identifiers and dollar-quoted bodies become `?`. `:name` is ojdbc's own syntax and stays; `?`
 * products are untouched. Kept for callers that only need the rewritten text; use
 * `bindJdbcSql` when parameters are present (a `$n` may repeat or appear out of numeric order).
 */
export function toJdbcSql(sql: string, preset: JdbcPreset): string {
  if (preset.placeholders !== '$n') return sql
  return rewritePlaceholders(sql).sql
}

export interface JdbcSqlBinding<T> {
  readonly sql: string
  /** One entry per `?`, in appearance order (`params[source - 1]`), so repeated `$1` occurrences are bound twice. */
  readonly params: readonly T[]
  /** Zero-based source parameter index for each `?`. */
  readonly order: readonly number[]
}

/**
 * Rewrites a PostgreSQL statement's `$n` placeholders to the positional `?` pgjdbc expects and
 * reorders the supplied parameters to match: `$1 … $1` binds the first value twice, `$2 … $1`
 * swaps them. The Host still gives parameters in `$n` order; only what reaches JDBC changes.
 */
export function bindJdbcSql<T>(sql: string, params: readonly T[], preset: JdbcPreset): JdbcSqlBinding<T> {
  if (preset.placeholders !== '$n') {
    return { sql, params: [...params], order: params.map((_value, index) => index) }
  }
  const rewritten = rewritePlaceholders(sql)
  const ordered = rewritten.order.map((source) => {
    if (!Number.isSafeInteger(source) || source < 1 || source > params.length) {
      throw dataError(`The SQL references parameter $${source}, but ${params.length} parameter${params.length === 1 ? ' was' : 's were'} supplied.`, 'DC_PARAM_COUNT')
    }
    return params[source - 1]!
  })
  return { sql: rewritten.sql, params: ordered, order: rewritten.order.map((source) => source - 1) }
}

/** `{host} {port} {database} {service} {user}` from the connection options; a missing optional piece renders empty, a missing `{host}` is a data error (validation catches both earlier). */
export function renderJdbcUrl(template: string, values: Readonly<Record<string, string | number | undefined>>): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = values[name]
    if (value === undefined || value === '') {
      if (name !== 'host') return ''
      throw dataError('The JDBC URL template needs a host.', 'DC_JDBC_URL')
    }
    return String(value)
  })
}
