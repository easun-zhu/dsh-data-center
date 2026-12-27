import type {
  DeclaredFeature, DriverManifest, FieldSpec, ProductId, ProductManifest, SqlAuthoringProfile, StatementCategory,
} from '@dsh-data-center/driver-sdk/wire'
import { productBadgeIcon } from '@dsh-data-center/driver-sdk/wire'
import type { OracleProductId } from './profile.ts'

const zh = (text: string) => ({ zh: text, en: text })

/**
 * Leading keywords of statements that implicitly commit an open transaction: Oracle DDL commits
 * before and after itself, and ANALYZE, AUDIT / NOAUDIT, COMMENT and the DCL statements belong to
 * that family too (Oracle SQL Reference, "Types of SQL Statements"). The session's transaction
 * mirror reads this same list.
 */
export const IMPLICIT_COMMIT_KEYWORDS: readonly string[] = Object.freeze([
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'COMMENT', 'RENAME', 'PURGE', 'AUDIT', 'NOAUDIT', 'ANALYZE',
])

/**
 * Oracle lexical facts. Oracle uses standard '' string escaping, has no dollar quoting, no
 * executable comments and no extra string quotes (`q'[…]'` literals are covered by
 * `supportsQQuote`). A `/` alone on its line ends the statement before it (the SQL*Plus convention
 * for PL/SQL blocks) and is part of no statement. `BEGIN` / `CASE` / `LOOP` / `IF` open a level
 * closed by a named or bare `END`, so the inner `;` of a PL/SQL block never ends the statement.
 */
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
  // Oracle block comments nest (`/* a /* b */ c */` is one comment).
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
    // BEGIN and DECLARE start PL/SQL blocks (which may write); they are not transaction control.
    BEGIN: 'maintain', DECLARE: 'maintain',
    COMMIT: 'transaction', ROLLBACK: 'transaction', SAVEPOINT: 'transaction',
    ANALYZE: 'maintain', AUDIT: 'maintain', COMMENT: 'maintain', LOCK: 'maintain', PURGE: 'maintain',
    FLASHBACK: 'maintain', SET: 'maintain',
    // A CTE is a read unless its body contains a data-modifying statement; core scans the CTE body.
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
    // `TIMESTAMP '…'` / `TIMESTAMP '… TZH:TZM'` typed literals; a JSON column takes a plain string literal.
    // Oracle has no ISO 8601 duration literal: an interval is `INTERVAL '1 02:03:04' DAY TO SECOND`
    // (`unit-text`), which `dialect.literal()` renders from the PostgreSQL text a cell carries.
    timestampLiteral: 'typed', timestamptzLiteral: 'typed', intervalLiteral: 'unit-text', jsonLiteral: 'text',
  },
}

const sharedFields: readonly FieldSpec[] = [
  {
    key: 'host', label: zh('主机'), kind: 'text', role: 'host', required: true, default: 'localhost',
    placeholder: 'localhost', help: zh('主机名或 IPv4 地址，不包含协议、端口或路径。'),
  },
  {
    key: 'port', label: zh('端口'), kind: 'integer', role: 'port', min: 1, max: 65535, default: 1521,
  },
  {
    key: 'user', label: zh('用户'), kind: 'text', role: 'user', required: true, placeholder: 'scott',
    help: zh('OceanBase Oracle 模式可填写 user@tenant#cluster。'),
  },
  {
    key: 'service', label: zh('服务名'), kind: 'text', role: 'service', required: true, placeholder: 'XEPDB1',
    help: zh('Easy Connect 的 service name；连接串为 host:port/service。'),
  },
  {
    // The namespace level `schema` must map to a connection field for the v3 manifest contract.
    // Leaving it blank keeps the login user's default schema; a chosen value becomes CURRENT_SCHEMA.
    key: 'schema', label: zh('模式'), kind: 'text', role: 'database', required: false, placeholder: '当前用户的默认模式',
    help: zh('可选；运行时以 CURRENT_SCHEMA 切换，不改变连接用户。小写名会在服务端拒绝时按大写重试。'),
  },
  {
    key: 'tls', label: 'TLS', kind: 'enum', default: 'require',
    options: [
      { value: 'disabled', label: zh('禁用（明文传输凭据，不安全）') },
      { value: 'prefer', label: zh('优先') },
      { value: 'require', label: zh('要求') },
    ],
    help: zh('默认 require，只使用 TCPS；Oracle 当前不提供系统信任库下的 verify-full。disabled 会明文发送凭据，仅限明确可信的本机测试。'),
  },
]

const sharedFeatures: Readonly<Record<string, DeclaredFeature>> = {
  'query.execute': { available: true },
  'query.cancel': { available: true, limits: { mode: 'protocol' } },
  // A real node-oracledb resultSet cursor; no multi-result `next()`.
  'result.continue': { available: true, limits: { mode: 'cursor' } },
  // `SET TRANSACTION ISOLATION LEVEL` knows READ COMMITTED and SERIALIZABLE only; savepoints are
  // `SAVEPOINT` / `ROLLBACK TO SAVEPOINT`, and READ ONLY is a begin choice (`SET TRANSACTION READ ONLY`).
  'transaction.managed': {
    available: true,
    limits: { isolations: ['read-committed', 'serializable'], savepoints: true, readOnlyBegin: true },
  },
  'catalog.browse': { available: true },
  'catalog.ddl': { available: true },
  'catalog.routines': { available: true, limits: { kinds: ['procedure', 'function', 'package', 'package-body'] } },
  'catalog.search': { available: true },
  'session.list': { available: true },
  // `ALTER SYSTEM KILL SESSION … IMMEDIATE` only; statement-level `cancel()` has its own path.
  'session.kill': { available: true, limits: { modes: ['terminate'] } },
  // A heap table without a primary key locates its rows by the ROWID pseudo-column.
  // ROWID locates heap rows without a primary key; same-shape inserts become one multi-row VALUES.
  'data.edit': { available: true, limits: { rowidAliases: ['ROWID'], batchInsert: true } },
}

/**
 * Both products share the Oracle-protocol plan paths: `EXPLAIN PLAN` + `DBMS_XPLAN.DISPLAY` for the
 * estimated plan, and for the actual plan a real execution of the statement wrapped in
 * `FETCH FIRST 1000 ROWS ONLY` under the `GATHER_PLAN_STATISTICS` hint, read back through
 * `DBMS_XPLAN.DISPLAY_CURSOR` after locating the cursor by `V$SESSION.PREV_SQL_ID` (see planner.ts for
 * why neither `STATISTICS_LEVEL = ALL` nor a client-truncated cursor works). Per-tenant usability
 * (PLAN_TABLE, the V$ catalog) is decided by probe().
 */
const protocolFeatures: Readonly<Record<string, DeclaredFeature>> = {
  ...sharedFeatures,
  'planner.estimated': { available: true },
  'planner.analyze': { available: true },
}

function product(id: OracleProductId, label: ProductManifest['label'], description: ProductManifest['description'], features: Readonly<Record<string, DeclaredFeature>>): ProductManifest {
  return {
    id: id as ProductId,
    label,
    ...(description === undefined ? {} : { description }),
    // Oracle's own red; the OceanBase compatibility mode reuses the OceanBase badge with an inner ring.
    icon: id === 'oracle' ? productBadgeIcon('OR', '#C74634') : productBadgeIcon('OB', '#0A6EBD', { ring: true }),
    namespaces: [{ key: 'schema', label: zh('模式') }],
    fields: sharedFields,
    secretSlots: [{ key: 'password', label: zh('密码'), required: false }],
    authoring: oracleAuthoring,
    features,
  }
}

export const oracleManifest: DriverManifest = {
  apiVersion: 3,
  id: 'oracledb' as DriverManifest['id'],
  version: '1.0.0',
  label: zh('Oracle Thin / OceanBase Oracle'),
  products: [
    product('oracle', zh('Oracle Database'), zh('通过 node-oracledb Thin 连接 Oracle Database 12c 及以上版本。'), protocolFeatures),
    product('oceanbase-oracle', zh('OceanBase（Oracle 兼容模式）'), zh('通过 Oracle 协议连接 OceanBase Oracle 兼容模式；部分字典视图可能需要额外权限。'), protocolFeatures),
  ],
}

export const ORACLE_PRODUCT_IDS: readonly OracleProductId[] = ['oracle', 'oceanbase-oracle']
