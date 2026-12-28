/** Static MySQL-family SQL facts shared by native MySQL, OceanBase MySQL and JDBC knowledge. */
import type { DeclaredFeature, SqlAuthoringProfile, StatementCategory } from '@dsh-data-center/driver-sdk/wire'

const statementCategories: Readonly<Record<string, StatementCategory>> = Object.freeze({
  SELECT: 'read', SHOW: 'read', DESCRIBE: 'read', DESC: 'read', TABLE: 'read', VALUES: 'read', HANDLER: 'read',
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

/** Statements that implicitly end an open MySQL transaction. */
export const IMPLICIT_COMMIT_KEYWORDS: readonly string[] = Object.freeze([
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'LOAD', 'LOCK', 'UNLOCK',
  'ANALYZE', 'OPTIMIZE', 'REPAIR', 'FLUSH',
])

export const mysqlAuthoring: SqlAuthoringProfile = {
  version: 2,
  editorLanguageId: 'mysql',
  identifierQuote: '`',
  stringQuote: "'",
  extraStringQuotes: ['"'],
  stringEscape: 'backslash',
  escapeStringPrefixes: [],
  lineComments: ['--', '#'],
  lineCommentRequiresWhitespace: true,
  lineCommentWhitespaceMarkers: ['--'],
  blockComments: [{ start: '/*', end: '*/', nested: false }],
  executableComments: ['/*!'],
  supportsDollarQuote: false,
  batchTerminator: '',
  routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'],
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF', 'REPEAT', 'WHILE'],
  statementCategories: { ...statementCategories },
  lockingReadPatterns: ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?UPDATE\\b', '\\bFOR\\s+SHARE\\b', '\\bLOCK\\s+IN\\s+SHARE\\s+MODE\\b'],
  writingReadPatterns: ['\\bINTO\\s+(?:OUTFILE|DUMPFILE)\\b', '\\bINTO\\s+TEMPORARY\\b'],
  implicitCommitKeywords: IMPLICIT_COMMIT_KEYWORDS,
  keywords: keywords.filter((word, index) => !word.includes(' ') && keywords.indexOf(word) === index),
  literals: {
    booleanLiteral: 'integers', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'iso-8601', jsonLiteral: 'text',
  },
}

/** Capabilities implemented by the shared mysql2 session kernel. */
export const mysqlFeatures: Readonly<Record<string, DeclaredFeature>> = Object.freeze({
  'query.execute': { available: true, limits: { paramModes: ['in', 'out', 'inout'] } },
  'query.cancel': { available: true, limits: { mode: 'protocol' } },
  'result.continue': { available: true, limits: { mode: 'offset', nextResultSet: true } },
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
  'session.kill': { available: true, limits: { modes: ['cancel', 'terminate'] } },
  'data.edit': { available: true, limits: { batchInsert: true } },
})
