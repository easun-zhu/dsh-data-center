/** Static Oracle-family SQL facts shared by native Oracle and compatible transports. */
import type { SqlAuthoringProfile, StatementCategory } from '@dsh-data-center/driver-sdk/wire'

export const IMPLICIT_COMMIT_KEYWORDS: readonly string[] = Object.freeze([
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'COMMENT', 'RENAME', 'PURGE', 'AUDIT', 'NOAUDIT', 'ANALYZE',
])

export const oracleAuthoring: SqlAuthoringProfile = {
  version: 2,
  editorLanguageId: 'oracle',
  identifierQuote: '"',
  stringQuote: "'",
  extraStringQuotes: [],
  stringEscape: 'standard',
  escapeStringPrefixes: [],
  lineComments: ['--'],
  lineCommentRequiresWhitespace: false,
  blockComments: [{ start: '/*', end: '*/', nested: true }],
  executableComments: [],
  supportsDollarQuote: false,
  batchTerminator: '/',
  supportsQQuote: true,
  anonymousBlock: true,
  routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'TYPE', 'LIBRARY'],
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF'],
  statementCategories: {
    SELECT: 'read', SHOW: 'read', DESCRIBE: 'read', DESC: 'read', TABLE: 'read', VALUES: 'read',
    EXPLAIN: 'explain',
    INSERT: 'insert', UPDATE: 'update', DELETE: 'delete', MERGE: 'update',
    CREATE: 'create', ALTER: 'alter', DROP: 'drop', RENAME: 'alter', TRUNCATE: 'drop',
    GRANT: 'grant', REVOKE: 'grant',
    CALL: 'call', EXECUTE: 'call', EXEC: 'call',
    BEGIN: 'maintain', DECLARE: 'maintain',
    COMMIT: 'transaction', ROLLBACK: 'transaction', SAVEPOINT: 'transaction',
    ANALYZE: 'maintain', AUDIT: 'maintain', COMMENT: 'maintain', LOCK: 'maintain', PURGE: 'maintain',
    FLASHBACK: 'maintain', SET: 'maintain',
    WITH: 'read',
  } satisfies Record<string, StatementCategory>,
  lockingReadPatterns: ['\\bFOR\\s+UPDATE\\b'],
  writingReadPatterns: [],
  implicitCommitKeywords: IMPLICIT_COMMIT_KEYWORDS,
  keywords: [
    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'FROM', 'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER',
    'JOIN', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'INNER', 'CROSS', 'ON', 'UNION', 'ALL', 'DISTINCT', 'AS',
    'INTO', 'VALUES', 'CREATE', 'ALTER', 'DROP', 'TABLE', 'VIEW', 'MATERIALIZED', 'INDEX', 'SEQUENCE',
    'TRIGGER', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'BODY', 'BEGIN', 'END', 'DECLARE', 'IF', 'THEN', 'ELSE',
    'ELSIF', 'LOOP', 'WHILE', 'FOR', 'RETURN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'GRANT', 'REVOKE',
    'EXPLAIN', 'PLAN', 'WITH', 'CONNECT', 'START', 'USING', 'CASE', 'WHEN', 'NULL', 'IS', 'NOT', 'AND',
    'OR', 'IN', 'EXISTS', 'BETWEEN', 'LIKE', 'ESCAPE', 'ROWNUM', 'ROWID', 'SYSDATE', 'SYSTIMESTAMP',
    'DUAL', 'PRAGMA', 'EXCEPTION', 'RAISE', 'CURSOR', 'OPEN', 'FETCH', 'CLOSE', 'BULK', 'COLLECT',
    'EXECUTE', 'IMMEDIATE', 'CALL', 'RENAME', 'TRUNCATE', 'ANALYZE', 'AUDIT', 'COMMENT', 'LOCK', 'PURGE',
    'FLASHBACK', 'REFRESH', 'PARTITION', 'OVER', 'WINDOW', 'LATERAL', 'PIVOT', 'DESCRIBE', 'SHOW', 'TABLE',
  ],
  literals: {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'function', name: 'HEXTORAW' }, arrayLiteral: 'json-text',
    timestampLiteral: 'typed', timestamptzLiteral: 'typed', intervalLiteral: 'unit-text', jsonLiteral: 'text',
  },
}
