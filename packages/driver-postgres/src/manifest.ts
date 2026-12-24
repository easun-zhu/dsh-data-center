/** PostgreSQL DriverPack manifest: declarative product facts only, no pg import. */
import type {
  DeclaredFeature, DriverManifest, FieldSpec, ProductManifest, SqlAuthoringProfile, StatementCategory,
} from '@dsh-data-center/driver-sdk/wire'
import { driverId, productBadgeIcon, productId } from '@dsh-data-center/driver-sdk/wire'

export const DRIVER_ID = 'postgres'
export const PRODUCT_ID = 'postgres'
export const DRIVER_VERSION = '1.0.0'
export const MIN_SERVER_VERSION = '12'

const fields: readonly FieldSpec[] = [
  { key: 'host', label: { zh: '主机', en: 'Host' }, kind: 'text', role: 'host', required: true, default: 'localhost', placeholder: 'localhost' },
  { key: 'port', label: { zh: '端口', en: 'Port' }, kind: 'integer', role: 'port', default: 5432, min: 1, max: 65535 },
  { key: 'user', label: { zh: '用户', en: 'User' }, kind: 'text', role: 'user', required: true },
  { key: 'database', label: { zh: '数据库', en: 'Database' }, kind: 'text', role: 'database', required: true },
  {
    key: 'ssl', label: { zh: 'SSL 模式', en: 'SSL mode' }, kind: 'enum', default: 'prefer',
    options: [
      { value: 'disabled', label: { zh: '禁用', en: 'Disabled' } },
      { value: 'prefer', label: { zh: '优先（不校验证书）', en: 'Prefer (no certificate verification)' } },
      { value: 'require', label: { zh: '要求（严格校验）', en: 'Require (strict verification)' } },
    ],
    help: { zh: 'prefer 请求 TLS 但不校验证书；require 严格校验证书。', en: 'prefer requests TLS without certificate verification; require verifies the certificate.' },
  },
]

const features: Readonly<Record<string, DeclaredFeature>> = {
  'query.execute': { available: true },
  'query.cancel': { available: true, limits: { mode: 'protocol' } },
  'result.continue': { available: true, limits: { mode: 'cursor' } },
  // PostgreSQL has three isolation levels (there is no read uncommitted; snapshot is spelled
  // repeatable read). No savepoint facet yet; `begin({ readOnly })` opens `BEGIN READ ONLY`.
  'transaction.managed': {
    available: true,
    limits: { isolations: ['read-committed', 'repeatable-read', 'serializable'], savepoints: false, readOnlyBegin: true },
  },
  'catalog.browse': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'catalog.ddl': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'catalog.routines': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'catalog.search': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'planner.estimated': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'planner.analyze': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'session.list': { available: true, minServerVersion: MIN_SERVER_VERSION },
  // pg_terminate_backend only; the `cancel` mode (pg_cancel_backend of another session) is a later step.
  'session.kill': { available: true, minServerVersion: MIN_SERVER_VERSION, limits: { modes: ['terminate'] } },
  'data.edit': { available: true, minServerVersion: MIN_SERVER_VERSION },
}

const statementCategories: Readonly<Record<string, StatementCategory>> = {
  SELECT: 'read', VALUES: 'read', TABLE: 'read', SHOW: 'read', DESCRIBE: 'read', DESC: 'read', FETCH: 'read', MOVE: 'read',
  EXPLAIN: 'explain',
  INSERT: 'insert', UPDATE: 'update', DELETE: 'delete', MERGE: 'update',
  CREATE: 'create', ALTER: 'alter', RENAME: 'alter', DROP: 'drop', TRUNCATE: 'drop',
  GRANT: 'grant', REVOKE: 'grant',
  CALL: 'call', DO: 'call', EXECUTE: 'call',
  VACUUM: 'maintain', ANALYZE: 'maintain', ANALYSE: 'maintain', CLUSTER: 'maintain', REINDEX: 'maintain', REFRESH: 'maintain',
  COPY: 'maintain', COMMENT: 'maintain', SET: 'maintain', RESET: 'maintain', LOCK: 'maintain', CLOSE: 'maintain',
  DECLARE: 'maintain', PREPARE: 'maintain', DEALLOCATE: 'maintain', LISTEN: 'maintain', UNLISTEN: 'maintain', NOTIFY: 'maintain',
  CHECKPOINT: 'maintain', DISCARD: 'maintain', LOAD: 'maintain', IMPORT: 'maintain', REASSIGN: 'maintain', SECURITY: 'maintain',
  BEGIN: 'transaction', START: 'transaction', COMMIT: 'transaction', END: 'transaction', ROLLBACK: 'transaction', ABORT: 'transaction',
  SAVEPOINT: 'transaction', RELEASE: 'transaction',
  // A CTE is a read unless its body contains a data-modifying statement; core scans the CTE body.
  WITH: 'read',
}

const keywords: readonly string[] = [
  'ABORT', 'ACTION', 'ADD', 'ALL', 'ALTER', 'ANALYSE', 'ANALYZE', 'AND', 'ANY', 'ARRAY', 'AS', 'ASC', 'ASYMMETRIC',
  'AUTHORIZATION', 'BEGIN', 'BETWEEN', 'BOTH', 'BY', 'CASCADE', 'CASE', 'CAST', 'CHECK', 'COLLATE', 'COLUMN', 'COMMENT',
  'COMMIT', 'CONCURRENTLY', 'CONFLICT', 'CONSTRAINT', 'COPY', 'CREATE', 'CROSS', 'CURRENT_DATE', 'CURRENT_TIME',
  'CURRENT_TIMESTAMP', 'CURRENT_USER', 'CYCLE', 'DATABASE', 'DEALLOCATE', 'DEFAULT', 'DEFERRABLE', 'DELETE', 'DESC',
  'DISTINCT', 'DO', 'DROP', 'ELSE', 'END', 'EXCEPT', 'EXCLUDE', 'EXISTS', 'EXPLAIN', 'FALSE', 'FETCH', 'FILTER', 'FOR',
  'FOREIGN', 'FROM', 'FULL', 'FUNCTION', 'GENERATED', 'GRANT', 'GROUP', 'HAVING', 'IDENTITY', 'IF', 'ILIKE', 'IN',
  'INDEX', 'INHERITS', 'INNER', 'INSERT', 'INTERSECT', 'INTO', 'IS', 'ISNULL', 'JOIN', 'KEY', 'LANGUAGE', 'LATERAL',
  'LEFT', 'LIKE', 'LIMIT', 'MATERIALIZED', 'MERGE', 'NATURAL', 'NOT', 'NOTNULL', 'NULL', 'NULLS', 'OFFSET', 'ON', 'ONLY',
  'OR', 'ORDER', 'OUTER', 'OVER', 'OVERRIDING', 'OWNED', 'PARTITION', 'PLACING', 'PRIMARY', 'PROCEDURE', 'PUBLIC',
  'REFERENCES', 'REFRESH', 'REINDEX', 'RELEASE', 'RENAME', 'REPLACE', 'RESET', 'RESTART', 'RESTRICT', 'RETURNING', 'RETURNS',
  'REVOKE', 'RIGHT', 'ROLE', 'ROLLBACK', 'ROW', 'ROWS', 'RULE', 'SAVEPOINT', 'SCHEMA', 'SELECT', 'SEQUENCE', 'SESSION',
  'SET', 'SHARE', 'SHOW', 'SIMILAR', 'SOME', 'START', 'STATEMENT', 'STORED', 'SYMMETRIC', 'TABLE', 'TABLESAMPLE', 'TEMP',
  'TEMPORARY', 'THEN', 'TO', 'TRANSACTION', 'TRIGGER', 'TRUE', 'TRUNCATE', 'TYPE', 'UNBOUNDED', 'UNION', 'UNIQUE', 'UPDATE',
  'USER', 'USING', 'VACUUM', 'VALUES', 'VIEW', 'WHEN', 'WHERE', 'WINDOW', 'WITH', 'WITHIN', 'WITHOUT', 'WORK', 'ZONE',
]

const authoring: SqlAuthoringProfile = {
  version: 2,
  editorLanguageId: 'postgresql',
  identifierQuote: '"',
  stringQuote: "'",
  // A double-quoted word is always an identifier under every PostgreSQL setting.
  extraStringQuotes: [],
  stringEscape: 'standard',
  // `E'…'` opens a backslash-escaped string regardless of standard_conforming_strings.
  escapeStringPrefixes: ['E'],
  lineComments: ['--'],
  // `5--3` is `5 - (-3)`: PostgreSQL needs no whitespace after the second dash.
  lineCommentRequiresWhitespace: false,
  // PostgreSQL block comments nest (`/* a /* b */ c */` is one comment).
  blockComments: [{ start: '/*', end: '*/', nested: true }],
  executableComments: [],
  supportsDollarQuote: true,
  // No `GO` / `/` line: the semicolon ends a statement.
  batchTerminator: '',
  // Most bodies live in dollar quotes; `BEGIN ATOMIC` (SQL-standard) bodies do not.
  routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'TRIGGER'],
  // plpgsql closes every block with `END LOOP` / `END CASE` / `END IF` (or a bare `END`); there is no
  // `END WHILE` / `END REPEAT`.
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF'],
  statementCategories,
  keywords,
  lockingReadPatterns: ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?(?:UPDATE|SHARE)\\b'],
  // `SELECT … INTO [TEMP] new_table` writes a table from a read statement.
  writingReadPatterns: ['\\bINTO\\s+(?:TEMP(?:ORARY)?\\s+)?[A-Za-z_"\\[]'],
  // Every DDL statement is transactional in PostgreSQL: nothing commits implicitly.
  implicitCommitKeywords: [],
  literals: {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'backslash-hex', cast: 'bytea' }, arrayLiteral: 'brace-list',
    // Timestamps are bare text; intervals are unit text (`interval '1 day'`); json takes a plain string.
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'unit-text', jsonLiteral: 'text',
  },
}

export const postgresProduct: ProductManifest = {
  id: productId(PRODUCT_ID),
  label: { zh: 'PostgreSQL', en: 'PostgreSQL' },
  description: { zh: 'PostgreSQL 关系数据库（最低支持 12 版）。', en: 'PostgreSQL relational database (version 12 or newer).' },
  icon: productBadgeIcon('PG', '#336791'),
  namespaces: [{ key: 'schema', label: { zh: '模式', en: 'Schema' } }],
  fields,
  secretSlots: [{ key: 'password', label: { zh: '密码', en: 'Password' }, required: false }],
  authoring,
  features,
}

export const manifest: DriverManifest = {
  apiVersion: 3,
  id: driverId(DRIVER_ID),
  version: DRIVER_VERSION,
  label: { zh: 'PostgreSQL 驱动', en: 'PostgreSQL driver' },
  products: [postgresProduct],
}
