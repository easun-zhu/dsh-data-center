/**
 * JDBC presets (design: docs/design/2026-12-27-jdbc-driver-integration.md §2, §6, §7): data, not code. A preset is
 * what the 「驱动」 dialog shows for one database type (URL template, port, property allowlist, the
 * driver classes to expect) and what a JDBC session later reuses from a native pack (catalog SQL,
 * planner, sessions, dialect, error tables) through the compatibility mode. `generic` is the depth
 * every driver gets: JDBC `DatabaseMetaData` only.
 *
 * The built-in families are MySQL, PostgreSQL, Oracle and OceanBase's two SQL modes (the products
 * with native-pack knowledge a JDBC connection can reuse); custom databases pick a compatibility
 * mode and may name any product (TiDB → mysql, Kingbase → postgresql, 达梦 → oracle or generic).
 */
import type { IsolationLevel, JdbcCompatModeView, JdbcFamilyView } from '@dsh-data-center/driver-sdk/wire'

export type JdbcPresetId = 'generic' | 'mysql' | 'postgresql' | 'oracle' | 'oceanbase-mysql' | 'oceanbase-oracle'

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
const OCEANBASE_TEMPLATE = 'jdbc:oceanbase://{host}:{port}/{database}'
const OCEANBASE_ALLOWLIST = [
  'useCursorFetch', 'useServerPrepStmts', 'useSSL', 'requireSSL', 'verifyServerCertificate', 'sslMode',
  'serverTimezone', 'connectionTimeZone', 'characterEncoding', 'allowPublicKeyRetrieval',
  'connectTimeout', 'socketTimeout', 'allowMultiQueries', 'rewriteBatchedStatements',
]
const OCEANBASE_PROPERTY_DEFAULTS = { useCursorFetch: 'true', useServerPrepStmts: 'true', useSSL: 'false' }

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
    propertyDefaults: { useCursorFetch: 'true', useServerPrepStmts: 'true', characterEncoding: 'UTF-8', connectTimeout: '15000', sslMode: 'DISABLED' },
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
    propertyDefaults: { sslmode: 'disable', connectTimeout: '15', prepareThreshold: '5' },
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
  'oceanbase-mysql': {
    id: 'oceanbase-mysql',
    label: 'OceanBase（MySQL 模式）',
    hint: {
      zh: 'OceanBase MySQL 模式：OceanBase Connector/J；租户 / 集群 / SERVICE 连接字段，游标取数，复用 MySQL 目录、计划与会话',
      en: 'OceanBase MySQL mode via OceanBase Connector/J: tenant / cluster / SERVICE fields, cursor fetch, and the MySQL catalog, planner and sessions',
    },
    urlTemplate: OCEANBASE_TEMPLATE,
    defaultPort: 2881,
    databaseOptional: true,
    namespaceIsDatabase: true,
    driverClasses: ['com.oceanbase.jdbc.Driver'],
    propertyAllowlist: OCEANBASE_ALLOWLIST,
    propertyDefaults: OCEANBASE_PROPERTY_DEFAULTS,
    streaming: 'mysql-cursor',
    placeholders: '?',
    transaction: { implicitCommit: true, readOnlyBegin: true, savepoints: true, isolations: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'] },
    features: { catalogDdl: true, planner: true, sessions: true, editBatch: true },
    reuse: 'mysql',
  },
  'oceanbase-oracle': {
    id: 'oceanbase-oracle',
    label: 'OceanBase（Oracle 模式）',
    hint: {
      zh: 'OceanBase Oracle 模式：OceanBase Connector/J；租户 / 集群 / SERVICE 连接字段，游标取数，使用 OceanBase Oracle 目录配置',
      en: 'OceanBase Oracle mode via OceanBase Connector/J: tenant / cluster / SERVICE fields, cursor fetch, and the OceanBase Oracle catalog profile',
    },
    urlTemplate: OCEANBASE_TEMPLATE,
    defaultPort: 2881,
    databaseOptional: true,
    driverClasses: ['com.oceanbase.jdbc.Driver'],
    propertyAllowlist: OCEANBASE_ALLOWLIST,
    propertyDefaults: OCEANBASE_PROPERTY_DEFAULTS,
    streaming: 'mysql-cursor',
    placeholders: '?',
    transaction: { implicitCommit: true, readOnlyBegin: true, savepoints: true, isolations: ['read-committed', 'serializable'] },
    features: { catalogDdl: true, planner: true, sessions: true, editBatch: true },
    reuse: 'oracle',
  },
}

type BuiltInPresetId = 'mysql' | 'postgresql' | 'oracle' | 'oceanbase-mysql' | 'oceanbase-oracle'
const BADGES: Readonly<Record<BuiltInPresetId, { readonly code: string; readonly color: string }>> = {
  mysql: { code: 'MY', color: '#00758F' }, postgresql: { code: 'PG', color: '#336791' }, oracle: { code: 'OR', color: '#C74634' },
  'oceanbase-mysql': { code: 'OB', color: '#0A6EBD' }, 'oceanbase-oracle': { code: 'OB', color: '#0A6EBD' },
}
/** The built-in families share their ids with the native packs' product ids, so the connection form groups native and JDBC connections of one database. */
const FAMILY_IDS: Readonly<Record<BuiltInPresetId, string>> = {
  mysql: 'mysql', postgresql: 'postgres', oracle: 'oracle', 'oceanbase-mysql': 'oceanbase-mysql', 'oceanbase-oracle': 'oceanbase-oracle',
}
const BUILT_IN: readonly BuiltInPresetId[] = ['mysql', 'postgresql', 'oracle', 'oceanbase-mysql', 'oceanbase-oracle']
const COMPAT_PRESETS: readonly JdbcPresetId[] = ['generic', 'mysql', 'postgresql', 'oracle']

function presetOf(id: JdbcPresetId): JdbcPreset { return JDBC_PRESETS[id] }

/** The built-in database types: native driver plus the optional JDBC way to connect. */
export const JDBC_FAMILIES: readonly JdbcFamilyView[] = BUILT_IN.map((id) => {
  const preset = presetOf(id)
  return {
    id: FAMILY_IDS[id], label: preset.label, builtIn: true, presetId: id, badge: BADGES[id], urlTemplate: preset.urlTemplate, defaultPort: preset.defaultPort,
    driverClasses: preset.driverClasses, propertyAllowlist: preset.propertyAllowlist, propertyDefaults: preset.propertyDefaults,
  }
})

/** Compatibility modes a custom database chooses from; `generic` first. */
export const JDBC_COMPAT_MODES: readonly JdbcCompatModeView[] = COMPAT_PRESETS.map((id) => {
  const preset = presetOf(id)
  return {
    id, label: id === 'generic' ? { zh: '通用', en: 'Generic' } : { zh: `${preset.label} 兼容`, en: `${preset.label} compatible` },
    hint: preset.hint, urlTemplate: preset.urlTemplate, defaultPort: preset.defaultPort,
    propertyAllowlist: preset.propertyAllowlist, propertyDefaults: preset.propertyDefaults,
  }
})

/** Whether the preset reuses a native pack's knowledge (facet adapters exist for MySQL, PostgreSQL, Oracle and both OceanBase modes). */
export function reuseOf(preset: JdbcPreset): boolean { return preset.reuse !== undefined }

/** Whether the connection uses OceanBase Connector/J's tenant / cluster / SERVICE username model. */
export function isOceanBasePreset(preset: JdbcPreset): boolean {
  return preset.id === 'oceanbase-mysql' || preset.id === 'oceanbase-oracle'
}

export function isJdbcPresetId(id: string): id is JdbcPresetId { return Object.hasOwn(JDBC_PRESETS, id) }

/** The preset behind a family or compatibility mode; unknown ids are refused. */
export function jdbcPreset(id: string): JdbcPreset {
  if (!isJdbcPresetId(id)) throw new Error(`Unknown JDBC preset "${id}".`)
  return JDBC_PRESETS[id]
}

const MYSQL_CURSOR_DRIVERS = new Set(['com.mysql.cj.jdbc.driver', 'com.mysql.jdbc.driver', 'com.oceanbase.jdbc.driver'])
const POSTGRES_CURSOR_DRIVERS = new Set(['org.postgresql.driver'])

/**
 * The streaming strategy a connection actually uses. Presets state it for their family; a custom
 * connection on the generic preset still gets the known driver's cursor strategy when its driver
 * class is Connector/J, OceanBase Connector/J or pgjdbc. Without that, a generic connection would
 * rely on the driver ignoring `setFetchSize`, which those drivers do until their own cursor mode is enabled.
 */
export function streamingFor(preset: JdbcPreset, driverClass: string): JdbcStreaming {
  if (preset.streaming !== 'plain') return preset.streaming
  const driver = driverClass.trim().toLowerCase()
  if (MYSQL_CURSOR_DRIVERS.has(driver)) return 'mysql-cursor'
  if (POSTGRES_CURSOR_DRIVERS.has(driver)) return 'postgres-tx-cursor'
  return 'plain'
}

function decodeQueryPart(text: string): string {
  try { return decodeURIComponent(text.replaceAll('+', ' ')) } catch { return text }
}

/** `key=value` pairs in a rendered JDBC URL; names are case-insensitive here, values stay as written. */
function urlProperties(url: string): ReadonlyMap<string, string> {
  const query = url.indexOf('?')
  const values = new Map<string, string>()
  if (query < 0) return values
  for (const part of url.slice(query + 1).split(/[&#]/)) {
    const equals = part.indexOf('=')
    const rawKey = (equals < 0 ? part : part.slice(0, equals)).trim()
    if (rawKey === '') continue
    const rawValue = equals < 0 ? '' : part.slice(equals + 1).trim()
    values.set(decodeQueryPart(rawKey).toLowerCase(), decodeQueryPart(rawValue))
  }
  return values
}

function explicitlyDisabled(value: string | undefined): boolean {
  return value !== undefined && ['false', '0', 'no', 'off'].includes(value.trim().toLowerCase())
}

/**
 * Connector/J's cursor fetch is a connection-level switch: `setFetchSize` alone is ignored by
 * default. The preset's connection properties are usually saved from the form, but older/custom
 * configurations (and generic connections using the same driver JAR) can lack them. Add the two
 * cursor switches unless the connection already names them, and let an explicit false in the
 * configuration or URL win — that is the user's opt-out, not something to override.
 */
export function withStreamingProperties(streaming: JdbcStreaming, properties: Readonly<Record<string, string>>, url = ''): Record<string, string> {
  const next = { ...properties }
  if (streaming !== 'mysql-cursor') return next
  const fromUrl = urlProperties(url)
  const configured = (name: string): string | undefined => {
    if (Object.hasOwn(properties, name)) return properties[name]
    const found = Object.keys(properties).find((key) => key.toLowerCase() === name.toLowerCase())
    if (found !== undefined) return properties[found]
    return undefined
  }
  const cursorFetch = configured('useCursorFetch')
  const serverPrep = configured('useServerPrepStmts')
  const urlCursorFetch = fromUrl.get('usecursorfetch')
  const urlServerPrep = fromUrl.get('useserverprepstmts')
  if (explicitlyDisabled(cursorFetch) || explicitlyDisabled(serverPrep) || explicitlyDisabled(urlCursorFetch) || explicitlyDisabled(urlServerPrep)) return next
  if (cursorFetch === undefined && urlCursorFetch === undefined) next['useCursorFetch'] = 'true'
  if (serverPrep === undefined && urlServerPrep === undefined) next['useServerPrepStmts'] = 'true'
  return next
}
