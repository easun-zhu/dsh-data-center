/**
 * Static manifest of the first-party SQLite DriverPack. It is plain data: nothing here opens a
 * file or imports a DSH runtime package, so `DriverCatalog.list()` can show the product without
 * loading SQLite.
 */
import type {
  DeclaredFeature, DriverContribution, DriverId, DriverManifest, FeatureState, ProductId, ProductManifest,
  SqlAuthoringProfile, StatementCategory,
} from '@dsh-data-center/driver-sdk/wire'

export const DRIVER_ID = 'sqlite'
export const DRIVER_VERSION = '1.0.0'
export const PRODUCT_ID = 'sqlite'

const driverLabel = { zh: 'SQLite 驱动', en: 'SQLite driver' }
const productLabel = { zh: 'SQLite 数据库', en: 'SQLite database' }

/**
 * SQLite's lexical statement families. WITH is deliberately `unknown`: a CTE can introduce a
 * SELECT or an INSERT/UPDATE/DELETE, so a lexer that only saw WITH cannot decide. PRAGMA,
 * ATTACH/DETACH, VACUUM and ANALYZE are maintenance, not plain reads (some PRAGMAs write).
 */
export const statementCategories: Readonly<Record<string, StatementCategory>> = Object.freeze({
  SELECT: 'read',
  VALUES: 'read',
  TABLE: 'read',
  SHOW: 'read',
  DESCRIBE: 'read',
  DESC: 'read',
  EXPLAIN: 'explain',
  WITH: 'unknown',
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
  version: 1,
  editorLanguageId: 'sqlite',
  identifierQuote: '"',
  stringQuote: "'",
  stringEscape: 'standard',
  lineComments: ['--'],
  blockComments: [{ start: '/*', end: '*/' }],
  supportsDollarQuote: false,
  statementCategories,
  keywords,
})

/**
 * Features with a real implementation and a matching probe result. Planner, server-session
 * administration and routines are intentionally absent: SQLite has none of those in this pack.
 */
export const featureDeclarations: Readonly<Record<string, DeclaredFeature>> = Object.freeze({
  'query.execute': Object.freeze({ available: true }),
  'query.cancel': Object.freeze({ available: true, limits: Object.freeze({ mode: 'destroy-session' }) }),
  'result.continue': Object.freeze({ available: true, limits: Object.freeze({ mode: 'cursor' }) }),
  'transaction.managed': Object.freeze({ available: true }),
  'catalog.browse': Object.freeze({ available: true }),
  'catalog.ddl': Object.freeze({ available: true }),
  'catalog.search': Object.freeze({ available: true }),
  'data.edit': Object.freeze({ available: true }),
})

export const productManifest: ProductManifest = {
  id: PRODUCT_ID as ProductId,
  label: productLabel,
  description: {
    zh: '嵌入式关系数据库；每个连接打开一个 SQLite 数据库文件，或一个仅当前会话可见的内存数据库。',
    en: 'Embedded relational database: each connection opens one SQLite file or a session-local in-memory database.',
  },
  namespaces: [{ key: 'database', label: { zh: '数据库', en: 'Database' } }],
  fields: [
    {
      key: 'path',
      label: { zh: '数据库文件', en: 'Database file' },
      kind: 'path',
      required: true,
      placeholder: ':memory: 或数据库文件路径',
      help: {
        zh: 'SQLite 数据库文件路径。填写 :memory: 使用仅当前会话可见的内存数据库；不存在的文件不会自动创建。',
        en: 'Path to a SQLite database file. Use :memory: for a session-local in-memory database; a missing file is never created implicitly.',
      },
    },
  ],
  // readOnly is managed by the connection record (access), not by a product field.
  secretSlots: [],
  authoring,
  features: featureDeclarations,
}

export const manifest: DriverManifest = {
  apiVersion: 1,
  id: DRIVER_ID as DriverId,
  version: DRIVER_VERSION,
  label: driverLabel,
  products: [productManifest],
}

/** Feature-state map returned by `DriverSession.probe`; keys mirror the manifest declarations. */
export function probeFeatureStates(): Readonly<Record<string, FeatureState>> {
  return {
    'query.execute': { state: 'supported' },
    'query.cancel': { state: 'supported', limits: { mode: 'destroy-session' } },
    'result.continue': { state: 'supported', limits: { mode: 'cursor' } },
    'transaction.managed': { state: 'supported' },
    'catalog.browse': { state: 'supported' },
    'catalog.ddl': { state: 'supported' },
    'catalog.search': { state: 'supported' },
    'data.edit': { state: 'supported' },
  }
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
