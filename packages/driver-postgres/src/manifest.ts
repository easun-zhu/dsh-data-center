/** PostgreSQL DriverPack manifest: declarative product facts only, no pg import. */
import type {
  DeclaredFeature, DriverManifest, FieldSpec, ProductManifest, SqlAuthoringProfile, StatementCategory,
} from '@dsh-data-center/driver-sdk/wire'
import { driverId, productBadgeIcon, productId } from '@dsh-data-center/driver-sdk/wire'

export const DRIVER_ID = 'postgres'
export const PRODUCT_ID = 'postgres'
export const DRIVER_VERSION = '1.1.1'
export const MIN_SERVER_VERSION = '12'
/** The TLS modes the `ssl` field offers, in libpq's meaning (see `runtime.ts` `SslMode`). */
export const SSL_MODES: readonly SslModeId[] = ['disabled', 'prefer', 'require', 'verify-full']
export type SslModeId = 'disabled' | 'prefer' | 'require' | 'verify-full'

/** A PEM file field: client certificates are valid in every TLS mode (also `prefer` / `require`). */
function tlsFileField(key: 'sslCa' | 'sslCert' | 'sslKey', zh: string, en: string, help: { readonly zh: string; readonly en: string }): FieldSpec {
  return { key, label: { zh, en }, kind: 'path', sensitive: false, help, visibleWhen: { field: 'ssl', notEquals: 'disabled' } }
}

const fields: readonly FieldSpec[] = [
  { key: 'host', label: { zh: '主机', en: 'Host' }, kind: 'text', role: 'host', required: true, default: 'localhost', placeholder: 'localhost' },
  { key: 'port', label: { zh: '端口', en: 'Port' }, kind: 'integer', role: 'port', default: 5432, min: 1, max: 65535 },
  { key: 'user', label: { zh: '用户', en: 'User' }, kind: 'text', role: 'user', required: true },
  { key: 'database', label: { zh: '数据库', en: 'Database' }, kind: 'text', role: 'database', required: true },
  {
    key: 'schema', label: { zh: '默认模式', en: 'Default schema' }, kind: 'text', role: 'database', default: 'public', placeholder: 'public',
    help: {
      zh: '连接默认打开的 schema（namespace）；留空使用服务器 search_path 的默认 schema。',
      en: 'Schema (namespace) the connection opens by default; empty uses the server search_path default.',
    },
  },
  {
    key: 'ssl', label: { zh: 'SSL 模式', en: 'SSL mode' }, kind: 'enum', default: 'disabled',
    options: [
      { value: 'disabled', label: { zh: '禁用（明文传输凭据，不安全）', en: 'Disabled (plaintext credentials, unsafe)' } },
      { value: 'prefer', label: { zh: '优先（不校验证书，失败回退明文）', en: 'Prefer (no certificate verification, falls back to plaintext)' } },
      { value: 'require', label: { zh: '要求（加密，不校验证书）', en: 'Require (encrypted, certificate not verified)' } },
      { value: 'verify-full', label: { zh: '要求并校验证书与主机名', en: 'Verify certificate chain and host name' } },
    ],
    help: {
      zh: '默认 disabled：连接与凭据以明文传输。生产或不可信网络建议改选 verify-full（校验证书链与主机名，sslCa 留空时用系统信任库）；require 只加密不校验证书，prefer 会回退明文。',
      en: 'Defaults to disabled: the connection and credentials are sent in plaintext. For production or untrusted networks choose verify-full (verifies the certificate chain and host name, using the system trust store when sslCa is empty); require encrypts without verification and prefer can fall back to plaintext.',
    },
  },
  tlsFileField('sslCa', 'CA 证书', 'CA certificate', {
    zh: 'PEM 格式的 CA 证书文件，verify-full 时用它校验服务器证书；留空用系统信任库。', en: 'PEM CA file used by verify-full to verify the server certificate; the system store when empty.',
  }),
  tlsFileField('sslCert', '客户端证书', 'Client certificate', {
    zh: 'PEM 格式的客户端证书文件（服务器要求客户端证书时）。', en: 'PEM client certificate file (when the server requires client certificates).',
  }),
  tlsFileField('sslKey', '客户端私钥', 'Client key', {
    zh: 'PEM 格式的客户端私钥文件，与客户端证书配对。', en: 'PEM client key file that pairs with the client certificate.',
  }),
]

const features: Readonly<Record<string, DeclaredFeature>> = {
  'query.execute': { available: true },
  'query.cancel': { available: true, limits: { mode: 'protocol' } },
  'result.continue': { available: true, limits: { mode: 'cursor' } },
  // PostgreSQL has three isolation levels (there is no read uncommitted; snapshot is spelled
  // repeatable read); SAVEPOINT / ROLLBACK TO SAVEPOINT are managed; `begin({ readOnly })` opens
  // `BEGIN READ ONLY`.
  'transaction.managed': {
    available: true,
    limits: { isolations: ['read-committed', 'repeatable-read', 'serializable'], savepoints: true, readOnlyBegin: true },
  },
  'catalog.browse': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'catalog.ddl': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'catalog.routines': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'catalog.search': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'planner.estimated': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'planner.analyze': { available: true, minServerVersion: MIN_SERVER_VERSION },
  'session.list': { available: true, minServerVersion: MIN_SERVER_VERSION },
  // cancel → pg_cancel_backend (stops the running statement); terminate → pg_terminate_backend.
  'session.kill': { available: true, minServerVersion: MIN_SERVER_VERSION, limits: { modes: ['cancel', 'terminate'] } },
  'data.edit': { available: true, minServerVersion: MIN_SERVER_VERSION, limits: { batchInsert: true } },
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
  identifierFolding: 'lower',
  identifierExtraChars: '$',
  identifierLeadingUnderscore: true,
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
  reservedKeywords: [
    'ALL', 'ANALYSE', 'ANALYZE', 'AND', 'ANY', 'ARRAY', 'AS', 'ASC', 'ASYMMETRIC', 'BOTH', 'CASE', 'CAST', 'CHECK',
    'COLLATE', 'COLUMN', 'CONSTRAINT', 'CREATE', 'CURRENT_CATALOG', 'CURRENT_DATE', 'CURRENT_ROLE', 'CURRENT_TIME',
    'CURRENT_TIMESTAMP', 'CURRENT_USER', 'DEFAULT', 'DEFERRABLE', 'DESC', 'DISTINCT', 'DO', 'ELSE', 'END', 'EXCEPT',
    'FALSE', 'FETCH', 'FOR', 'FOREIGN', 'FROM', 'GRANT', 'GROUP', 'HAVING', 'IN', 'INITIALLY', 'INTERSECT', 'INTO',
    'LATERAL', 'LEADING', 'LIMIT', 'LOCALTIME', 'LOCALTIMESTAMP', 'NOT', 'NULL', 'OFFSET', 'ON', 'ONLY', 'OR', 'ORDER',
    'PLACING', 'PRIMARY', 'REFERENCES', 'RETURNING', 'SELECT', 'SESSION_USER', 'SOME', 'SYMMETRIC', 'SYSTEM_USER',
    'TABLE', 'THEN', 'TO', 'TRAILING', 'TRUE', 'UNION', 'UNIQUE', 'USER', 'USING', 'VARIADIC', 'WHEN', 'WHERE', 'WINDOW',
    'WITH',
  ],
  // UPDATE / NO KEY UPDATE / SHARE / KEY SHARE all lock rows; `FOR KEY SHARE` was the old hole.
  lockingReadPatterns: ['\\bFOR\\s+(?:(?:NO\\s+)?KEY\\s+)?(?:UPDATE|SHARE)\\b'],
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
