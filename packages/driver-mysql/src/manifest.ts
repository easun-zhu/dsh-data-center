/** Static DriverPack manifest: one pack, two products sharing SQL authoring facts and features. */
import { driverId, productBadgeIcon, productId, type DeclaredFeature, type DriverManifest, type FieldSpec, type JsonObject, type ProductManifest, type SqlAuthoringProfile, type StatementCategory } from '@dsh-data-center/driver-sdk/wire'
import { MYSQL_PRODUCT_IDS, MYSQL_PROFILES } from './profiles.ts'

export const MYSQL_DRIVER_ID = 'mysql2'
export const MYSQL_DRIVER_VERSION = '1.0.0'

const statementCategories: Readonly<Record<string, StatementCategory>> = Object.freeze({
  SELECT: 'read', SHOW: 'read', DESCRIBE: 'read', DESC: 'read', TABLE: 'read', VALUES: 'read', HANDLER: 'read',
  // A CTE is a read unless its body contains a data-modifying statement; core scans the CTE body.
  WITH: 'read',
  EXPLAIN: 'explain',
  INSERT: 'insert', REPLACE: 'insert', LOAD: 'insert',
  UPDATE: 'update',
  DELETE: 'delete',
  CREATE: 'create',
  ALTER: 'alter', RENAME: 'alter',
  DROP: 'drop', TRUNCATE: 'drop',
  GRANT: 'grant', REVOKE: 'grant',
  CALL: 'call', DO: 'call',
  SET: 'maintain', USE: 'maintain', ANALYZE: 'maintain', OPTIMIZE: 'maintain', REPAIR: 'maintain', CHECK: 'maintain',
  FLUSH: 'maintain', KILL: 'maintain', LOCK: 'maintain', UNLOCK: 'maintain', CACHE: 'maintain', RESET: 'maintain',
  INSTALL: 'maintain', UNINSTALL: 'maintain', SHUTDOWN: 'maintain', PURGE: 'maintain', CHANGE: 'maintain',
  BEGIN: 'transaction', START: 'transaction', COMMIT: 'transaction', ROLLBACK: 'transaction',
  SAVEPOINT: 'transaction', RELEASE: 'transaction', XA: 'transaction',
  PREPARE: 'unknown', EXECUTE: 'unknown', DEALLOCATE: 'unknown',
})

const keywords: readonly string[] = Object.freeze([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL', 'USING', 'ON', 'AS',
  'AND', 'OR', 'NOT', 'XOR', 'NULL', 'IS', 'IN', 'LIKE', 'REGEXP', 'RLIKE', 'BETWEEN', 'EXISTS', 'ANY', 'SOME', 'ALL',
  'GROUP', 'BY', 'ORDER', 'ASC', 'DESC', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT', 'DISTINCT', 'DISTINCTROW',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CAST', 'CONVERT', 'COLLATE', 'OVER', 'PARTITION', 'WINDOW', 'RECURSIVE', 'LATERAL',
  'TRUE', 'FALSE', 'UNKNOWN', 'INTERVAL', 'DEFAULT', 'AUTO_INCREMENT', 'PRIMARY', 'UNIQUE', 'FOREIGN', 'REFERENCES', 'KEY',
  'INDEX', 'CONSTRAINT', 'CHECK', 'ENGINE', 'CHARSET', 'COLLATION', 'COMMENT', 'TEMPORARY', 'IF', 'EXISTS', 'VIEW',
  'OR REPLACE', 'ALGORITHM', 'DEFINER', 'SQL SECURITY', 'INVOKER', 'RETURNS', 'DETERMINISTIC', 'READS SQL DATA', 'NO SQL',
  'BINARY', 'UNSIGNED', 'SIGNED', 'ZEROFILL', 'CHARACTER SET', 'VARCHAR', 'CHAR', 'TEXT', 'BLOB', 'INT', 'INTEGER', 'BIGINT',
  'SMALLINT', 'TINYINT', 'MEDIUMINT', 'DECIMAL', 'NUMERIC', 'FLOAT', 'DOUBLE', 'REAL', 'DATE', 'TIME', 'DATETIME', 'TIMESTAMP',
  'YEAR', 'BOOLEAN', 'BOOL', 'JSON', 'ENUM', 'SET', 'BIT', 'DB', 'DATABASE', 'TABLE', 'TABLES', 'SCHEMA', 'PROCEDURE', 'FUNCTION',
  'TRIGGER', 'EVENT', 'USER', 'GRANT', 'REVOKE', 'IDENTIFIED', 'PASSWORD', 'FOR', 'TO', 'SHOW', 'DATABASES', 'TABLES', 'COLUMNS',
  'STATUS', 'VARIABLES', 'PROCESSLIST', 'CREATE', 'DROP', 'ALTER', 'RENAME', 'TRUNCATE', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE',
  'INTO', 'VALUES', 'VALUE', 'IGNORE', 'LOW_PRIORITY', 'HIGH_PRIORITY', 'DELAYED', 'QUICK', 'EXPLAIN', 'ANALYZE', 'FORMAT',
  'USE', 'BEGIN', 'START', 'TRANSACTION', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'LOCK', 'UNLOCK', 'CALL', 'DO',
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'IFNULL', 'COALESCE', 'NULLIF', 'NOW', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME',
  'CONCAT', 'SUBSTRING', 'TRIM', 'UPPER', 'LOWER', 'LENGTH', 'CHAR_LENGTH', 'ROUND', 'FLOOR', 'CEIL', 'ABS', 'MOD', 'RAND',
  'DATE_FORMAT', 'STR_TO_DATE', 'UNIX_TIMESTAMP', 'FROM_UNIXTIME', 'JSON_EXTRACT', 'JSON_OBJECT', 'JSON_ARRAY', 'ROW_NUMBER',
  'RANK', 'DENSE_RANK', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE', 'NTILE', 'GROUP_CONCAT', 'FOUND_ROWS', 'LAST_INSERT_ID',
  'DUPLICATE', 'CONFLICT', 'LOW_PRIORITY', 'SHARE', 'NOWAIT', 'SKIP', 'LOCKED', 'OF', 'MODE', 'ONLY', 'WRITE', 'READ',
])

/**
 * Leading keywords of statements that implicitly end an open transaction (MySQL DDL and the
 * administrative statements that commit). `SET` is deliberately absent: only `SET autocommit = 1`
 * commits, and the shared transaction rules handle that one; listing `SET` would flag every
 * `SET @var` as a commit. `BEGIN` / `START TRANSACTION` / `COMMIT` / `ROLLBACK` are transaction
 * control, not implicit commits, and are classified by the shared rules too. Shared with the
 * session's manual transaction mirror so both agree.
 */
export const IMPLICIT_COMMIT_KEYWORDS: readonly string[] = Object.freeze([
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'LOAD', 'LOCK', 'UNLOCK',
  'ANALYZE', 'OPTIMIZE', 'REPAIR', 'FLUSH',
])

export const mysqlAuthoring: SqlAuthoringProfile = {
  version: 2,
  editorLanguageId: 'mysql',
  identifierQuote: '`',
  stringQuote: "'",
  // Under the default sql_mode (no ANSI_QUOTES) a double-quoted word is a string literal.
  extraStringQuotes: ['"'],
  stringEscape: 'backslash',
  escapeStringPrefixes: [],
  lineComments: ['--', '#'],
  // `--` is a comment only when whitespace (or end of line) follows: `5--3` is `5 - (-3)`.
  lineCommentRequiresWhitespace: true,
  // Only `--` has the whitespace rule; `#comment` is a comment without any space (MySQL).
  lineCommentWhitespaceMarkers: ['--'],
  blockComments: [{ start: '/*', end: '*/', nested: false }],
  // `/*! … */` bodies are executed by the server (`/*!80000 … */` version comments included).
  executableComments: ['/*!'],
  supportsDollarQuote: false,
  batchTerminator: '',
  // Routine bodies are plain `BEGIN … END` text (no dollar quotes); their inner `;` never ends the statement.
  routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'],
  // Stored-program blocks closed by `END <word>` (`END WHILE`, `END IF`, `END LOOP`, `END REPEAT`, `END CASE`) or a bare `END`.
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF', 'REPEAT', 'WHILE'],
  statementCategories: { ...statementCategories },
  lockingReadPatterns: ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?UPDATE\\b', '\\bFOR\\s+SHARE\\b', '\\bLOCK\\s+IN\\s+SHARE\\s+MODE\\b'],
  writingReadPatterns: ['\\bINTO\\s+(?:OUTFILE|DUMPFILE)\\b', '\\bINTO\\s+TEMPORARY\\b'],
  implicitCommitKeywords: IMPLICIT_COMMIT_KEYWORDS,
  keywords: keywords.filter((word, index) => !word.includes(' ') && keywords.indexOf(word) === index),
  literals: {
    booleanLiteral: 'integers', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    // MySQL spells every temporal literal as bare text; intervals are `INTERVAL 'P1DT2H3M4S'`-style
    // ISO 8601 strings inside `INTERVAL` expressions, and a JSON column takes a plain string literal.
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'iso-8601', jsonLiteral: 'text',
  },
}

/**
 * Capabilities with a real implementation. A feature declares `limits` only when it has facts to
 * add: the SDK's `FEATURE_LIMITS_SCHEMAS` fixes each structure, and an absent `limits` means none.
 */
export function declaredFeatures(): Readonly<Record<string, DeclaredFeature>> {
  return {
    // `paramModes` lets `CALL p(?, ?)` declare OUT / INOUT parameters; they come back as `outParams`.
    'query.execute': { available: true, limits: { paramModes: ['in', 'out', 'inout'] } },
    'query.cancel': { available: true, limits: { mode: 'protocol' } },
    // Pages re-run the statement with LIMIT / OFFSET; a multi-result `CALL` reveals its later sets through `next()`.
    'result.continue': { available: true, limits: { mode: 'offset', nextResultSet: true } },
    // MySQL accepts every InnoDB isolation level on `begin`; `readOnly` begins with
    // `START TRANSACTION READ ONLY`; savepoints are `SAVEPOINT` / `ROLLBACK TO SAVEPOINT`.
    'transaction.managed': {
      available: true,
      limits: { isolations: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'], savepoints: true, readOnlyBegin: true },
    },
    'catalog.browse': { available: true },
    'catalog.ddl': { available: true },
    'catalog.routines': { available: true },
    'catalog.search': { available: true },
    'planner.estimated': { available: true },
    'planner.analyze': { available: true },
    'session.list': { available: true },
    // `cancel` is `KILL QUERY <id>` (the statement stops, the session stays), `terminate` is `KILL <id>`.
    'session.kill': { available: true, limits: { modes: ['cancel', 'terminate'] } },
    'data.edit': { available: true, limits: { batchInsert: true } },
  }
}

function connectionFields(): FieldSpec[] {
  return [
    { key: 'host', label: '主机', kind: 'text', role: 'host', required: true, default: 'localhost', placeholder: 'localhost' },
    { key: 'port', label: '端口', kind: 'integer', role: 'port', default: 3306, min: 1, max: 65535 },
    { key: 'user', label: '用户', kind: 'text', role: 'user', required: true },
    { key: 'database', label: '数据库', kind: 'text', role: 'database', required: false, help: '可留空；留空时每个 SQL 标签都要先在工具栏选择数据库才能执行。' },
    {
      key: 'tls', label: 'TLS', kind: 'enum', default: 'verify-full',
      options: [
        { value: 'disabled', label: '禁用（明文传输密码，不安全）' },
        { value: 'prefer', label: '优先 TLS（不校验证书；握手失败回退明文）' },
        { value: 'require', label: '要求 TLS（只加密，不校验证书）' },
        { value: 'verify-ca', label: '校验证书链（不校验主机名）' },
        { value: 'verify-full', label: '校验证书链与主机名' },
      ],
      help: '默认 verify-full：校验证书链与主机名，sslCa 留空时使用系统根证书。disabled 会明文发送凭据，仅限明确可信的本机测试。',
      section: 'TLS',
    },
    { key: 'sslCa', label: 'CA 证书', kind: 'path', role: 'path', placeholder: '/path/to/ca.pem', help: '受信任 CA 的 PEM 文件；verify-ca / verify-full 用它校验服务器证书链。', section: 'TLS', visibleWhen: { field: 'tls', notEquals: 'disabled' } },
    { key: 'sslCert', label: '客户端证书', kind: 'path', role: 'path', placeholder: '/path/to/client-cert.pem', help: '客户端证书（PEM），服务器要求双向 TLS 时填写。', section: 'TLS', visibleWhen: { field: 'tls', notEquals: 'disabled' } },
    { key: 'sslKey', label: '客户端私钥', kind: 'path', role: 'path', placeholder: '/path/to/client-key.pem', help: '客户端私钥（PEM），与 sslCert 配对。', section: 'TLS', visibleWhen: { field: 'tls', notEquals: 'disabled' } },
  ]
}

function productManifest(id: 'mysql' | 'oceanbase-mysql'): ProductManifest {
  const profile = MYSQL_PROFILES[id]
  return {
    id: productId(id),
    label: profile.label,
    description: profile.description,
    icon: id === 'mysql' ? productBadgeIcon('MY', '#00758F') : productBadgeIcon('OB', '#0A6EBD'),
    // The database field is optional: without a configured database the user has to pick one in
    // the toolbar before a SQL tab may run (otherwise MySQL answers ER_NO_DB_ERROR).
    namespaces: [{ key: 'database', label: '数据库', required: true }],
    fields: connectionFields(),
    secretSlots: [{ key: 'password', label: '密码', required: false }],
    authoring: {
      ...mysqlAuthoring,
      statementCategories: { ...mysqlAuthoring.statementCategories },
      keywords: [...mysqlAuthoring.keywords],
    },
    defaultOptions: { ...(profile.defaultOptions as JsonObject) },
    features: declaredFeatures(),
  }
}

export const manifest: DriverManifest = {
  apiVersion: 3,
  id: driverId(MYSQL_DRIVER_ID),
  version: MYSQL_DRIVER_VERSION,
  label: 'MySQL / OceanBase（MySQL 模式）',
  products: MYSQL_PRODUCT_IDS.map((id) => productManifest(id)),
}
