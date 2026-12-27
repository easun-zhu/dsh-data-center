/**
 * Dialects and lexical profiles of the JDBC presets (design §6.6): what the *user* writes stays the
 * product's dialect — `$1` for PostgreSQL, `:name` for Oracle, `?` elsewhere — and the session
 * rewrites what JDBC cannot take (`$n` → `?` for pgjdbc) right before sending. The generic depth
 * spells ANSI SQL; the presets that reuse a native pack's knowledge swap in that pack's dialect
 * once the facet adapters are attached.
 */
import type { DialectRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { quoteIdentifier as sdkQuoteIdentifier, skipLeadingTrivia } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ObjectRef, SqlAuthoringProfile, StatementCategory } from '@dsh-data-center/driver-sdk/wire'
import { dataError } from './errors.ts'
import { reuseOf, type JdbcPreset } from './presets.ts'
import { postgresDialect, postgresAuthoring } from '@dsh-data-center/driver-postgres/knowledge'
import { oracleDialect, oracleAuthoring } from '@dsh-data-center/driver-oracle/knowledge'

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
  literals: {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'iso-8601', jsonLiteral: 'text',
  },
}

/** MySQL / TiDB / OceanBase: backslash escapes, back-tick identifiers, `#` comments, DDL that commits. */
const MYSQL: SqlAuthoringProfile = {
  ...ANSI,
  editorLanguageId: 'mysql',
  identifierQuote: '`',
  extraStringQuotes: ['"'],
  stringEscape: 'backslash',
  lineComments: ['--', '#'],
  lineCommentRequiresWhitespace: true,
  lineCommentWhitespaceMarkers: ['--'],
  executableComments: ['/*!'],
  routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'],
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'REPEAT', 'WHILE'],
  lockingReadPatterns: ['\\bFOR\\s+UPDATE\\b', '\\bLOCK\\s+IN\\s+SHARE\\s+MODE\\b', '\\bFOR\\s+SHARE\\b'],
  writingReadPatterns: ['\\bINTO\\s+(OUTFILE|DUMPFILE)\\b', '\\bINTO\\s+@\\w+\\b'],
  implicitCommitKeywords: ['ALTER', 'CREATE', 'DROP', 'RENAME', 'TRUNCATE', 'COMMENT', 'GRANT', 'REVOKE', 'SET', 'LOCK', 'UNLOCK', 'ANALYZE', 'OPTIMIZE', 'REPAIR', 'FLUSH', 'RESET', 'START', 'BEGIN', 'USE', 'LOAD'],
  keywords: [...KEYWORDS, 'AUTO_INCREMENT', 'ENGINE', 'INNODB', 'CHARSET', 'COLLATE', 'DUPLICATE', 'IGNORE', 'LIMIT', 'ON', 'REGEXP', 'RLIKE', 'SIGNED', 'UNSIGNED', 'ZEROFILL'],
  literals: {
    booleanLiteral: 'integers', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'unit-text', jsonLiteral: 'text',
  },
}

/** PostgreSQL / Kingbase / openGauss: dollar quotes, `E'…'` strings, DDL that does not commit. */
const POSTGRES: SqlAuthoringProfile = {
  ...ANSI,
  editorLanguageId: 'pgsql',
  escapeStringPrefixes: ['E'],
  supportsDollarQuote: true,
  routineObjectKeywords: ['FUNCTION', 'PROCEDURE', 'DO'],
  blockOpeners: ['BEGIN', 'CASE', 'LOOP'],
  lockingReadPatterns: ['\\bFOR\\s+(UPDATE|SHARE|NO\\s+KEY\\s+UPDATE|KEY\\s+SHARE)\\b'],
  keywords: [...KEYWORDS, 'RETURNING', 'ILIKE', 'SIMILAR', 'SERIAL', 'OFFSET', 'FETCH', 'ONLY', 'VACUUM', 'ANALYZE', 'CONFLICT'],
  literals: {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'backslash-hex', cast: 'bytea' }, arrayLiteral: 'brace-list',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'unit-text', jsonLiteral: 'text',
  },
}

/** Oracle: `q'[…]'` literals, PL/SQL blocks, DDL that commits, `/` as a batch terminator. */
const ORACLE: SqlAuthoringProfile = {
  ...ANSI,
  editorLanguageId: 'plsql',
  supportsQQuote: true,
  anonymousBlock: true,
  batchTerminator: '/',
  routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY', 'TRIGGER', 'TYPE'],
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF'],
  lockingReadPatterns: ['\\bFOR\\s+UPDATE\\b'],
  implicitCommitKeywords: ['ALTER', 'CREATE', 'DROP', 'RENAME', 'TRUNCATE', 'COMMENT', 'GRANT', 'REVOKE', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'AUDIT', 'NOAUDIT', 'ANALYZE'],
  keywords: [...KEYWORDS, 'CONNECT', 'DUAL', 'FETCH', 'MINUS', 'NVL', 'ROWNUM', 'SEQUENCE', 'SYSDATE', 'NEXTVAL', 'CURRVAL', 'START'],
  literals: {
    booleanLiteral: 'integers', bytesLiteral: { kind: 'function', name: 'HEXTORAW' }, arrayLiteral: 'json-text',
    timestampLiteral: { function: 'TIMESTAMP' }, timestamptzLiteral: { function: 'TIMESTAMP' }, intervalLiteral: 'unit-text', jsonLiteral: 'text',
  },
}

/** The lexical profile of a preset; `generic` is ANSI. */
export function authoringOf(preset: JdbcPreset): SqlAuthoringProfile {
  // A preset that reuses a native pack takes that pack's profile verbatim, so the editor lexes
  // a JDBC connection exactly like the native one.
  if (reuseOf(preset)) return preset.id === 'postgresql' ? postgresAuthoring : oracleAuthoring
  switch (preset.id) {
    case 'mysql': return MYSQL
    case 'postgresql': return POSTGRES
    case 'oracle': return ORACLE
    default: return ANSI
  }
}

function literalString(text: string, preset: JdbcPreset): string {
  const escaped = preset.id === 'mysql' ? text.replaceAll('\\', '\\\\').replaceAll("'", "\\'") : text.replaceAll("'", "''")
  return `'${escaped}'`
}

function hexOf(base64: string): string { return Buffer.from(base64, 'base64').toString('hex').toUpperCase() }

/** The dialect the session exposes: the preset's quoting and placeholders, with literals spelled the product's way. */
export function dialectFor(preset: JdbcPreset): DialectRuntime {
  if (reuseOf(preset)) return preset.id === 'postgresql' ? postgresDialect : oracleDialect
  const quote = preset.id === 'mysql' ? '`' : '"'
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

/**
 * What reaches JDBC: pgjdbc takes `?` only, so `$1`, `$2`… outside strings, comments, quoted
 * identifiers and dollar-quoted bodies become `?` in order of appearance (the Host supplies the
 * parameters in that order). `:name` is ojdbc's own syntax and stays; `?` products are untouched.
 */
export function toJdbcSql(sql: string, preset: JdbcPreset): string {
  if (preset.placeholders !== '$n') return sql
  let out = ''
  let index = 0
  const n = sql.length
  const dollarTag = (): string | undefined => {
    const match = /^\$[A-Za-z_]*\$/.exec(sql.slice(index))
    return match === null ? undefined : match[0]
  }
  while (index < n) {
    const ch = sql[index]!
    if (ch === "'" || ch === '"') {
      const quote = ch
      let end = index + 1
      while (end < n) {
        if (sql[end] === quote) {
          if (sql[end + 1] === quote) { end += 2; continue }
          break
        }
        end += 1
      }
      out += sql.slice(index, Math.min(end + 1, n))
      index = Math.min(end + 1, n)
      continue
    }
    if (ch === '$') {
      const tag = dollarTag()
      if (tag !== undefined) {
        const close = sql.indexOf(tag, index + tag.length)
        const end = close < 0 ? n : close + tag.length
        out += sql.slice(index, end)
        index = end
        continue
      }
    }
    if (ch === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index)
      const stop = end < 0 ? n : end
      out += sql.slice(index, stop)
      index = stop
      continue
    }
    if (ch === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      const stop = end < 0 ? n : end + 2
      out += sql.slice(index, stop)
      index = stop
      continue
    }
    const parameter = /^\$(\d+)/.exec(sql.slice(index))
    if (parameter !== null && !/[A-Za-z_0-9$]/.test(sql[index + parameter[0].length] ?? '')) {
      out += '?'
      index += parameter[0].length
      continue
    }
    out += ch
    index += 1
  }
  return out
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
