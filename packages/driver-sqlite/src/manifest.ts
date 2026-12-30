/**
 * Static manifest of the first-party SQLite DriverPack. It is plain data: nothing here opens a
 * file or imports a DSH runtime package, so `DriverCatalog.list()` can show the product without
 * loading SQLite.
 */
import type {
  DeclaredFeature, DriverContribution, DriverId, DriverManifest, ProductId, ProductManifest,
  SqlAuthoringProfile, StatementCategory,
} from '@dsh-data-center/driver-sdk/wire'
import { productBadgeIcon } from '@dsh-data-center/driver-sdk/wire'

export const DRIVER_ID = 'sqlite'
export const DRIVER_VERSION = '1.0.0'
export const PRODUCT_ID = 'sqlite'

const driverLabel = { zh: 'SQLite 驱动', en: 'SQLite driver' }
const productLabel = { zh: 'SQLite 数据库', en: 'SQLite database' }

/**
 * SQLite's lexical statement families. WITH is a read unless core finds a data-modifying statement
 * in the CTE body. PRAGMA, ATTACH/DETACH, VACUUM and ANALYZE are maintenance, not plain reads
 * (some PRAGMAs write).
 */
export const statementCategories: Readonly<Record<string, StatementCategory>> = Object.freeze({
  SELECT: 'read',
  WITH: 'read',
  VALUES: 'read',
  TABLE: 'read',
  SHOW: 'read',
  DESCRIBE: 'read',
  DESC: 'read',
  EXPLAIN: 'explain',
  INSERT: 'insert',
  REPLACE: 'insert',
  UPDATE: 'update',
  DELETE: 'delete',
  CREATE: 'create',
  ALTER: 'alter',
  DROP: 'drop',
  GRANT: 'grant',
  REVOKE: 'grant',
  CALL: 'call',
  EXEC: 'call',
  EXECUTE: 'call',
  PRAGMA: 'maintain',
  ATTACH: 'maintain',
  DETACH: 'maintain',
  VACUUM: 'maintain',
  ANALYZE: 'maintain',
  REINDEX: 'maintain',
  BEGIN: 'transaction',
  START: 'transaction',
  COMMIT: 'transaction',
  END: 'transaction',
  ROLLBACK: 'transaction',
  SAVEPOINT: 'transaction',
  RELEASE: 'transaction',
})

/** Extra words for syntax highlight; all upper-case. */
export const keywords: readonly string[] = Object.freeze([
  'ABORT', 'ACTION', 'ADD', 'AFTER', 'ALL', 'ALTER', 'ALWAYS', 'ANALYZE', 'AND', 'AS', 'ASC',
  'ATTACH', 'AUTOINCREMENT', 'BEFORE', 'BEGIN', 'BETWEEN', 'BY', 'CASCADE', 'CASE', 'CAST', 'CHECK',
  'COLLATE', 'COLUMN', 'COMMIT', 'CONFLICT', 'CONSTRAINT', 'CREATE', 'CROSS', 'CURRENT', 'CURRENT_DATE',
  'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'DATABASE', 'DEFAULT', 'DEFERRABLE', 'DEFERRED', 'DELETE', 'DESC',
  'DETACH', 'DISTINCT', 'DO', 'DROP', 'EACH', 'ELSE', 'END', 'ESCAPE', 'EXCEPT', 'EXCLUDE',
  'EXCLUSIVE', 'EXISTS', 'EXPLAIN', 'FAIL', 'FILTER', 'FIRST', 'FOLLOWING', 'FOR', 'FOREIGN', 'FROM',
  'FULL', 'GENERATED', 'GLOB', 'GROUP', 'GROUPS', 'HAVING', 'IF', 'IGNORE', 'IMMEDIATE', 'IN', 'INDEX',
  'INDEXED', 'INITIALLY', 'INNER', 'INSERT', 'INSTEAD', 'INTERSECT', 'INTO', 'IS', 'ISNULL', 'JOIN',
  'KEY', 'LAST', 'LEFT', 'LIKE', 'LIMIT', 'MATCH', 'MATERIALIZED', 'NATURAL', 'NO', 'NOT', 'NOTHING',
  'NOTNULL', 'NULL', 'NULLS', 'OF', 'OFFSET', 'ON', 'OR', 'ORDER', 'OTHERS', 'OUTER', 'OVER',
  'PARTITION', 'PLAN', 'PRAGMA', 'PRECEDING', 'PRIMARY', 'QUERY', 'RAISE', 'RANGE', 'RECURSIVE',
  'REFERENCES', 'REGEXP', 'REINDEX', 'RELEASE', 'RENAME', 'REPLACE', 'RESTRICT', 'RETURNING', 'RIGHT',
  'ROLLBACK', 'ROW', 'ROWS', 'SAVEPOINT', 'SELECT', 'SET', 'TABLE', 'TEMP', 'TEMPORARY', 'THEN', 'TIES',
  'TO', 'TRANSACTION', 'TRIGGER', 'UNBOUNDED', 'UNION', 'UNIQUE', 'UPDATE', 'USING', 'VACUUM', 'VALUES',
  'VIEW', 'VIRTUAL', 'WHEN', 'WHERE', 'WINDOW', 'WITH', 'WITHOUT',
])

export const authoring: SqlAuthoringProfile = Object.freeze({
  version: 2,
  editorLanguageId: 'sqlite',
  identifierQuote: '"',
  identifierFolding: 'case-insensitive',
  identifierExtraChars: '$',
  identifierLeadingUnderscore: true,
  stringQuote: "'",
  // SQLite has no extra string quotes (a double-quoted word is an identifier), no escape-string
  // prefix and no comment whose body the server executes.
  extraStringQuotes: [],
  stringEscape: 'standard',
  escapeStringPrefixes: [],
  lineComments: ['--'],
  // `--` starts a comment wherever it appears, even glued to a token (`5--3` is `5` then a comment).
  lineCommentRequiresWhitespace: false,
  blockComments: [{ start: '/*', end: '*/', nested: false }],
  executableComments: [],
  supportsDollarQuote: false,
  batchTerminator: '',
  // `CREATE TRIGGER … BEGIN … END` bodies carry `;` between their statements.
  routineObjectKeywords: ['TRIGGER'],
  // SQLite has no PL/SQL-style IF/LOOP/REPEAT blocks. Only a trigger body and a CASE expression
  // nest; treating plain identifiers with those names as block openers swallowed following SQL.
  blockOpeners: ['BEGIN', 'CASE'],
  statementCategories,
  // SQLite has no locking read, no read statement that writes, and no statement that implicitly
  // commits: DDL is transactional.
  lockingReadPatterns: [],
  writingReadPatterns: [],
  implicitCommitKeywords: [],
  keywords,
  // Every literal is bare text: temporal values are untyped strings, an interval has no SQLite type
  // of its own (ISO 8601 where one is spelled), and a JSON column takes a plain string literal.
  literals: {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'iso-8601', jsonLiteral: 'text',
  } as const,
})

/**
 * Features with a real implementation and a matching probe result. Execution plans, server-session
 * administration and routines are intentionally absent: an embedded file database has no DBA use for
 * them in this pack.
 */
export const featureDeclarations: Readonly<Record<string, DeclaredFeature>> = Object.freeze({
  'query.execute': Object.freeze({ available: true }),
  'query.cancel': Object.freeze({ available: true, limits: Object.freeze({ mode: 'destroy-session' }) }),
  'result.continue': Object.freeze({ available: true, limits: Object.freeze({ mode: 'cursor' }) }),
  // SQLite is serializable by nature (one writer at a time, file locking): that is the only level
  // `begin({ isolation })` accepts. The runner issues `BEGIN` / `BEGIN IMMEDIATE`; SQLite's native
  // SAVEPOINT / ROLLBACK TO / RELEASE are exposed by the transaction facet. There is no read-only
  // transaction option.
  'transaction.managed': Object.freeze({
    available: true, limits: Object.freeze({ isolations: ['serializable'], savepoints: true, readOnlyBegin: false }),
  }),
  'catalog.browse': Object.freeze({ available: true }),
  'catalog.ddl': Object.freeze({ available: true }),
  'catalog.search': Object.freeze({ available: true }),
  'data.edit': Object.freeze({ available: true, limits: Object.freeze({ batchInsert: true, rowidAliases: ['rowid', '_rowid_', 'oid'] }) }),
})

export const productManifest: ProductManifest = {
  id: PRODUCT_ID as ProductId,
  label: productLabel,
  icon: productBadgeIcon('SQ', '#0F80CC'),
  description: {
    zh: '嵌入式关系数据库；每个连接打开一个 SQLite 数据库文件，或一个仅当前会话可见的内存数据库。',
    en: 'Embedded relational database: each connection opens one SQLite file or a session-local in-memory database.',
  },
  // SQLite has no connection field selecting a namespace: the file is the connection and the
  // available databases (`main`, `temp`, ATTACH aliases) come from `pragma_database_list`.
  namespaces: [],
  fields: [
    {
      key: 'path',
      label: { zh: '数据库文件', en: 'Database file' },
      kind: 'path',
      role: 'path',
      required: true,
      placeholder: ':memory:、数据库文件路径或 file: URI',
      help: {
        zh: 'SQLite 数据库文件路径。填写 :memory: 使用仅当前会话可见的内存数据库；以 file: 开头按 URI 文件名打开（如 file:data.db?mode=ro 只读），由 SQLite 自己解释；普通路径不存在时不会自动创建。',
        en: 'Path to a SQLite database file. Use :memory: for a session-local in-memory database; a name starting with file: opens as a URI filename interpreted by SQLite itself (for example file:data.db?mode=ro for read-only); a missing plain path is never created implicitly.',
      },
    },
    {
      key: 'busyTimeoutMs',
      label: { zh: '忙碌超时（毫秒）', en: 'Busy timeout (ms)' },
      kind: 'integer',
      default: 5000,
      min: 0,
      max: 600000,
      help: {
        zh: '遇到锁时等待的毫秒数（PRAGMA busy_timeout）。0 表示立即返回 SQLITE_BUSY。',
        en: 'Milliseconds to wait when the database is locked (PRAGMA busy_timeout). 0 returns SQLITE_BUSY at once.',
      },
    },
  ],
  // readOnly is managed by the connection record (access), not by a product field.
  secretSlots: [],
  authoring,
  features: featureDeclarations,
}

export const manifest: DriverManifest = {
  apiVersion: 3,
  id: DRIVER_ID as DriverId,
  version: DRIVER_VERSION,
  label: driverLabel,
  products: [productManifest],
}

export const contribution: DriverContribution = {
  manifest,
  /** Lazy product runtime: importing it opens no file and spawns no runner. */
  async load(productId: string): Promise<unknown> {
    if (productId !== PRODUCT_ID) throw new Error(`SQLite DriverPack does not declare product "${productId}".`)
    const runtime = await import('./runtime.ts')
    return runtime.createSqliteRuntime()
  },
}
