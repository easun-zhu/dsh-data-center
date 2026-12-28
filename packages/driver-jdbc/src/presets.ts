/**
 * JDBC presets (design: docs/design/2026-12-27-jdbc-driver-integration.md §2, §6, §7): data, not code. A preset is
 * what the 「驱动」 dialog shows for one database type (URL template, port, property allowlist, the
 * driver classes to expect) and what a JDBC session later reuses from a native pack (catalog SQL,
 * planner, sessions, dialect, error tables) through the compatibility mode. `generic` is the depth
 * every driver gets: JDBC `DatabaseMetaData` only.
 *
 * The built-in families are MySQL, PostgreSQL and Oracle (the products with a native pack whose
 * knowledge a JDBC connection can reuse); custom databases pick a compatibility mode and may name
 * any product (TiDB → mysql, Kingbase → postgresql, 达梦 → oracle or generic).
 */
import type { IsolationLevel, JdbcCompatModeView, JdbcFamilyView } from '@dsh-data-center/driver-sdk/wire'

export type JdbcPresetId = 'generic' | 'mysql' | 'postgresql' | 'oracle'

/** How a preset streams rows (design §6.2): the fetch-size call plus any transaction wrapping. */
export type JdbcStreaming = 'mysql-cursor' | 'postgres-tx-cursor' | 'plain'
/** The placeholder dialect the user writes; what reaches JDBC is always `?`. */
export type JdbcPlaceholders = '?' | '$n' | ':name'

export interface JdbcPreset {
  readonly id: JdbcPresetId
  readonly label: string
  readonly hint: { readonly zh: string; readonly en: string }
  readonly urlTemplate: string
  readonly defaultPort?: number
  /**
   * Whether `{database}` may be left empty. MySQL connects at the server level without a selected
   * database; PostgreSQL defaults to a database named after the user.
   */
  readonly databaseOptional?: boolean
  /**
   * Whether the target namespace is the database itself (MySQL). A picked namespace then opens
   * that database on a fresh JDBC session; other presets treat the namespace as their schema.
   */
  readonly namespaceIsDatabase?: boolean
  /** Driver classes to expect, most recent first; the inspection prefers the first one present. */
  readonly driverClasses: readonly string[]
  readonly propertyAllowlist: readonly string[]
  readonly propertyDefaults: Readonly<Record<string, string>>
  readonly streaming: JdbcStreaming
  readonly placeholders: JdbcPlaceholders
  readonly transaction: {
    /** Whether the server commits DDL implicitly (MySQL, Oracle); the TS side tracks it like the native pack. */
    readonly implicitCommit: boolean
    readonly readOnlyBegin: boolean
    readonly savepoints: boolean
    readonly isolations: readonly IsolationLevel[]
  }
  /** Features beyond the generic depth; each names the native pack facet the session reuses. */
  readonly features: {
    readonly catalogDdl?: boolean
    readonly planner?: boolean
    readonly sessions?: boolean
    readonly editBatch?: boolean
  }
  /** The native pack whose facet factories the session reuses (`reuse` in design §7); undefined for `generic`. */
  readonly reuse?: 'mysql' | 'postgres' | 'oracle'
}

const MYSQL_TEMPLATE = 'jdbc:mysql://{host}:{port}/{database}'
const MYSQL_ALLOWLIST = [
  'allowPublicKeyRetrieval', 'useSSL', 'requireSSL', 'verifyServerCertificate', 'sslMode', 'serverTimezone', 'connectionTimeZone', 'characterEncoding',
  'useCursorFetch', 'useServerPrepStmts', 'connectTimeout', 'socketTimeout', 'tlsVersions', 'allowMultiQueries', 'rewriteBatchedStatements',
]
const PG_ALLOWLIST = ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'targetServerType', 'ApplicationName', 'connectTimeout', 'socketTimeout', 'prepareThreshold', 'readOnly']
const ORACLE_ALLOWLIST = [
  'oracle.net.wallet_location', 'oracle.net.tns_admin', 'oracle.net.authentication_services', 'oracle.jdbc.fanEnabled', 'oracle.net.CONNECT_TIMEOUT',
  'oracle.jdbc.ReadTimeout', 'oracle.jdbc.defaultRowPrefetch', 'oracle.jdbc.transparentNetworkProtocol',
]

export const JDBC_PRESETS: Readonly<Record<JdbcPresetId, JdbcPreset>> = {
  generic: {
    id: 'generic',
    label: 'JDBC',
    hint: { zh: '只用 JDBC DatabaseMetaData：执行 / 取消 / 续取 / 事务 / 通用目录 / 按主键编辑', en: 'JDBC DatabaseMetaData only: execute / cancel / continuation / transactions / generic catalog / primary-key editing' },
    urlTemplate: '',
    driverClasses: [],
    propertyAllowlist: [],
    propertyDefaults: {},
    streaming: 'plain',
    placeholders: '?',
    transaction: { implicitCommit: false, readOnlyBegin: true, savepoints: true, isolations: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'] },
    features: {},
  },
  mysql: {
    id: 'mysql',
    label: 'MySQL',
    hint: { zh: 'TiDB · OceanBase · StarRocks · Doris——复用 MySQL 的目录 SQL、计划与会话', en: 'TiDB · OceanBase · StarRocks · Doris — reuses the MySQL catalog SQL, planner and sessions' },
    urlTemplate: MYSQL_TEMPLATE,
    defaultPort: 3306,
    databaseOptional: true,
    namespaceIsDatabase: true,
    driverClasses: ['com.mysql.cj.jdbc.Driver', 'com.mysql.jdbc.Driver'],
    propertyAllowlist: MYSQL_ALLOWLIST,
    propertyDefaults: { useCursorFetch: 'true', useServerPrepStmts: 'true', characterEncoding: 'UTF-8', connectTimeout: '15000', sslMode: 'VERIFY_IDENTITY' },
    streaming: 'mysql-cursor',
    placeholders: '?',
    transaction: { implicitCommit: true, readOnlyBegin: false, savepoints: true, isolations: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'] },
    features: { catalogDdl: true, planner: true, sessions: true, editBatch: true },
    reuse: 'mysql',
  },
  postgresql: {
    id: 'postgresql',
    label: 'PostgreSQL',
    hint: { zh: 'Kingbase · openGauss——复用 PostgreSQL 的目录 SQL、计划与会话', en: 'Kingbase · openGauss — reuses the PostgreSQL catalog SQL, planner and sessions' },
    urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}',
    defaultPort: 5432,
    databaseOptional: true,
    driverClasses: ['org.postgresql.Driver'],
    propertyAllowlist: PG_ALLOWLIST,
    propertyDefaults: { sslmode: 'verify-full', connectTimeout: '15', prepareThreshold: '5' },
    streaming: 'postgres-tx-cursor',
    placeholders: '$n',
    transaction: { implicitCommit: false, readOnlyBegin: false, savepoints: true, isolations: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'] },
    features: { catalogDdl: true, planner: true, sessions: true },
    reuse: 'postgres',
  },
  oracle: {
    id: 'oracle',
    label: 'Oracle',
    hint: { zh: '复用 Oracle 的目录 SQL、计划与会话', en: 'Reuses the Oracle catalog SQL, planner and sessions' },
    urlTemplate: 'jdbc:oracle:thin:@//{host}:{port}/{service}',
    defaultPort: 1521,
    driverClasses: ['oracle.jdbc.OracleDriver'],
    propertyAllowlist: ORACLE_ALLOWLIST,
    propertyDefaults: { 'oracle.jdbc.fanEnabled': 'false', 'oracle.net.CONNECT_TIMEOUT': '15000' },
    streaming: 'plain',
    placeholders: ':name',
    transaction: { implicitCommit: true, readOnlyBegin: false, savepoints: true, isolations: ['read-committed', 'serializable'] },
    features: { catalogDdl: true, planner: true, sessions: true },
    reuse: 'oracle',
  },
}

type BuiltInPresetId = 'mysql' | 'postgresql' | 'oracle'
const BADGES: Readonly<Record<BuiltInPresetId, { readonly code: string; readonly color: string }>> = {
  mysql: { code: 'MY', color: '#00758F' }, postgresql: { code: 'PG', color: '#336791' }, oracle: { code: 'OR', color: '#C74634' },
}
/** The built-in families share their ids with the native packs' product ids, so the connection form groups native and JDBC connections of one database. */
const FAMILY_IDS: Readonly<Record<BuiltInPresetId, string>> = { mysql: 'mysql', postgresql: 'postgres', oracle: 'oracle' }
const BUILT_IN: readonly BuiltInPresetId[] = ['mysql', 'postgresql', 'oracle']

function presetOf(id: JdbcPresetId): JdbcPreset { return JDBC_PRESETS[id] }

/** The three built-in database types: native driver plus the optional JDBC way to connect. */
export const JDBC_FAMILIES: readonly JdbcFamilyView[] = BUILT_IN.map((id) => {
  const preset = presetOf(id)
  return {
    id: FAMILY_IDS[id], label: preset.label, builtIn: true, presetId: id, badge: BADGES[id], urlTemplate: preset.urlTemplate, defaultPort: preset.defaultPort,
    driverClasses: preset.driverClasses, propertyAllowlist: preset.propertyAllowlist, propertyDefaults: preset.propertyDefaults,
  }
})

/** Compatibility modes a custom database chooses from; `generic` first. */
export const JDBC_COMPAT_MODES: readonly JdbcCompatModeView[] = (['generic', ...BUILT_IN] as const).map((id) => {
  const preset = presetOf(id)
  return {
    id, label: id === 'generic' ? { zh: '通用', en: 'Generic' } : { zh: `${preset.label} 兼容`, en: `${preset.label} compatible` },
    hint: preset.hint, urlTemplate: preset.urlTemplate, defaultPort: preset.defaultPort,
    propertyAllowlist: preset.propertyAllowlist, propertyDefaults: preset.propertyDefaults,
  }
})

/** Whether the preset reuses a native pack's knowledge (facet adapters exist for MySQL, PostgreSQL and Oracle). */
export function reuseOf(preset: JdbcPreset): boolean { return preset.reuse !== undefined }

export function isJdbcPresetId(id: string): id is JdbcPresetId { return Object.hasOwn(JDBC_PRESETS, id) }

/** The preset behind a family or compatibility mode; unknown ids are refused. */
export function jdbcPreset(id: string): JdbcPreset {
  if (!isJdbcPresetId(id)) throw new Error(`Unknown JDBC preset "${id}".`)
  return JDBC_PRESETS[id]
}
