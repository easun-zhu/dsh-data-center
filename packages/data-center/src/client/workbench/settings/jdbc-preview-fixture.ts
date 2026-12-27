/**
 * PREVIEW FIXTURE for the JDBC groups of the 驱动 dialog. It stands in for the `JdbcSettingsView`
 * the Host's `JdbcRegistry` will serve one day (design: docs/JDBC驱动接入设计-2026-12-26.md §2–§4):
 * the built-in database families with their JDBC presets, a custom family, four configured
 * drivers, the detected Java runtime and the JVM processes the design's grouping rule produces.
 * Nothing here reaches the Host and nothing is persisted; `jdbc-settings.ts` keeps the editable copy.
 *
 * Like a manifest view, this file legitimately names products (labels, compatibility modes, URL
 * templates), which is why it is on the architecture check's product-id allowlist. Delete it and
 * the allowlist entry once the Host serves the real view.
 */
import type { JdbcCompatModeView, JdbcFamilyView, JdbcJarCandidate, JdbcSettingsView } from '../../../shared/types.ts'

/** The preview families and modes also carry the candidate inspect reports; the Host never sends it. */
export interface PreviewFamilyView extends JdbcFamilyView { readonly sample?: JdbcJarCandidate }
export interface PreviewCompatModeView extends JdbcCompatModeView { readonly sample?: JdbcJarCandidate }
export interface PreviewView extends Omit<JdbcSettingsView, 'families' | 'compatModes'> {
  readonly families: readonly PreviewFamilyView[]
  readonly compatModes: readonly PreviewCompatModeView[]
}
export function previewSampleOf(preset: JdbcFamilyView | JdbcCompatModeView | undefined): JdbcJarCandidate | undefined {
  return (preset as PreviewFamilyView | undefined)?.sample
}

const CONNECTOR_J = { driverClass: 'com.mysql.cj.jdbc.Driver', driverVersion: '8.4.0', title: 'Connector/J', classes: ['com.mysql.cj.jdbc.Driver', 'com.mysql.jdbc.Driver'] }
const PGJDBC = { driverClass: 'org.postgresql.Driver', driverVersion: '42.7.4', title: 'pgjdbc', classes: ['org.postgresql.Driver'] }
const OJDBC = { driverClass: 'oracle.jdbc.OracleDriver', driverVersion: '23.5.0', title: 'ojdbc11', classes: ['oracle.jdbc.OracleDriver'] }
const DM = { driverClass: 'dm.jdbc.driver.DmDriver', driverVersion: '8.1.3', title: 'DmJdbcDriver18', classes: ['dm.jdbc.driver.DmDriver'] }

const MYSQL_TEMPLATE = 'jdbc:mysql://{host}:{port}/{database}'
const MYSQL_ALLOWLIST = ['useSSL', 'allowPublicKeyRetrieval', 'serverTimezone', 'connectionTimeZone', 'characterEncoding', 'useCursorFetch', 'useServerPrepStmts', 'connectTimeout', 'socketTimeout', 'tlsVersions']
const MYSQL_DEFAULTS = { useCursorFetch: 'true', useServerPrepStmts: 'true', characterEncoding: 'UTF-8', connectTimeout: '15000' }

export const PREVIEW_JDBC_VIEW: PreviewView = {
  families: [
    {
      id: 'mysql', label: 'MySQL', builtIn: true, presetId: 'mysql', badge: { code: 'MY', color: '#00758F' },
      urlTemplate: MYSQL_TEMPLATE, defaultPort: 3306, driverClasses: CONNECTOR_J.classes,
      propertyAllowlist: MYSQL_ALLOWLIST, propertyDefaults: MYSQL_DEFAULTS, sample: CONNECTOR_J,
    },
    {
      id: 'postgresql', label: 'PostgreSQL', builtIn: true, presetId: 'postgresql', badge: { code: 'PG', color: '#336791' },
      urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}', defaultPort: 5432, driverClasses: PGJDBC.classes,
      propertyAllowlist: ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'targetServerType', 'ApplicationName', 'connectTimeout', 'socketTimeout', 'prepareThreshold'],
      propertyDefaults: { sslmode: 'prefer', connectTimeout: '15', prepareThreshold: '5' }, sample: PGJDBC,
    },
    {
      id: 'oracle', label: 'Oracle', builtIn: true, presetId: 'oracle', badge: { code: 'OR', color: '#C74634' },
      urlTemplate: 'jdbc:oracle:thin:@//{host}:{port}/{service}', defaultPort: 1521, driverClasses: OJDBC.classes,
      propertyAllowlist: ['oracle.net.wallet_location', 'oracle.net.tns_admin', 'oracle.jdbc.oracleConnection', 'oracle.net.authentication_services', 'oracle.jdbc.fanEnabled', 'oracle.net.CONNECT_TIMEOUT', 'oracle.jdbc.ReadTimeout'],
      propertyDefaults: { 'oracle.jdbc.fanEnabled': 'false', 'oracle.net.CONNECT_TIMEOUT': '15000' }, sample: OJDBC,
    },
    {
      id: 'custom-dm8', label: { zh: '达梦 DM8', en: 'DM8' }, builtIn: false, presetId: 'generic', badge: { code: 'DM', color: '#1F5FBF' },
      urlTemplate: 'jdbc:dm://{host}:{port}', defaultPort: 5236, driverClasses: DM.classes,
      propertyAllowlist: ['schema', 'compatibleMode', 'appName', 'connectTimeout', 'socketTimeout', 'encrypt', 'keyWords'],
      propertyDefaults: { schema: 'SYSDBA', connectTimeout: '15000' }, sample: DM,
    },
    {
      id: 'custom-tidb', label: 'TiDB', builtIn: false, presetId: 'mysql', badge: { code: 'Ti', color: '#E84067' },
      urlTemplate: MYSQL_TEMPLATE, defaultPort: 4000, driverClasses: CONNECTOR_J.classes,
      propertyAllowlist: MYSQL_ALLOWLIST, propertyDefaults: { useCursorFetch: 'true', useServerPrepStmts: 'false', connectTimeout: '15000' }, sample: CONNECTOR_J,
    },
  ],
  compatModes: [
    {
      id: 'generic', label: { zh: '通用', en: 'Generic' }, urlTemplate: '', defaultPort: undefined, propertyAllowlist: [], propertyDefaults: {}, sample: DM,
      hint: { zh: '只用 JDBC DatabaseMetaData：执行 / 取消 / 续取 / 事务 / 通用目录 / 按主键编辑；达梦、金仓等没有兼容预设的产品选这个', en: 'JDBC DatabaseMetaData only: execute / cancel / continuation / transactions / generic catalog / primary-key editing; pick this for products without a compatibility preset such as DM or Kingbase' },
    },
    {
      id: 'mysql', label: { zh: 'MySQL 兼容', en: 'MySQL compatible' }, urlTemplate: MYSQL_TEMPLATE, defaultPort: 3306, propertyAllowlist: MYSQL_ALLOWLIST, propertyDefaults: MYSQL_DEFAULTS, sample: CONNECTOR_J,
      hint: { zh: 'TiDB · OceanBase · StarRocks · Doris——复用 MySQL 的目录 SQL、计划与会话', en: 'TiDB · OceanBase · StarRocks · Doris — reuses the MySQL catalog SQL, planner and sessions' },
    },
    {
      id: 'postgresql', label: { zh: 'PostgreSQL 兼容', en: 'PostgreSQL compatible' }, urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}', defaultPort: 5432,
      propertyAllowlist: ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'targetServerType', 'ApplicationName', 'connectTimeout', 'socketTimeout', 'prepareThreshold'], propertyDefaults: { sslmode: 'prefer', connectTimeout: '15', prepareThreshold: '5' }, sample: PGJDBC,
      hint: { zh: 'Kingbase · openGauss——复用 PostgreSQL 的目录 SQL、计划与会话', en: 'Kingbase · openGauss — reuses the PostgreSQL catalog SQL, planner and sessions' },
    },
    {
      id: 'oracle', label: { zh: 'Oracle 兼容', en: 'Oracle compatible' }, urlTemplate: 'jdbc:oracle:thin:@//{host}:{port}/{service}', defaultPort: 1521,
      propertyAllowlist: ['oracle.net.wallet_location', 'oracle.net.tns_admin', 'oracle.net.authentication_services', 'oracle.jdbc.fanEnabled', 'oracle.net.CONNECT_TIMEOUT', 'oracle.jdbc.ReadTimeout'], propertyDefaults: { 'oracle.jdbc.fanEnabled': 'false', 'oracle.net.CONNECT_TIMEOUT': '15000' }, sample: OJDBC,
      hint: { zh: '复用 Oracle 的目录 SQL、计划与会话', en: 'Reuses the Oracle catalog SQL, planner and sessions' },
    },
  ],
  drivers: [
    {
      id: 'jdbc-postgresql-4274', familyId: 'postgresql', presetId: 'postgresql', driverClass: PGJDBC.driverClass, driverVersion: PGJDBC.driverVersion, driverTitle: PGJDBC.title,
      jars: [{ path: 'C:\\drivers\\postgresql-42.7.4.jar', digest: 'a1'.repeat(32), size: 1_081_512, name: 'postgresql-42.7.4.jar' }],
      urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}', defaultPort: 5432,
      properties: { sslmode: 'prefer', connectTimeout: '15', prepareThreshold: '5' }, jvmOptions: [], enabled: true, createdAt: 0, status: 'ready',
    },
    {
      id: 'jdbc-oracle-2350', familyId: 'oracle', presetId: 'oracle', driverClass: OJDBC.driverClass, driverVersion: OJDBC.driverVersion, driverTitle: OJDBC.title,
      jars: [{ path: 'C:\\drivers\\ojdbc11-23.5.0.24.07.jar', digest: 'b2'.repeat(32), size: 5_712_384, name: 'ojdbc11-23.5.0.24.07.jar' }, { path: 'C:\\drivers\\xstreams.jar', digest: 'c3'.repeat(32), size: 1_204_104, name: 'xstreams.jar' }],
      urlTemplate: 'jdbc:oracle:thin:@//{host}:{port}/{service}', defaultPort: 1521,
      properties: { 'oracle.jdbc.fanEnabled': 'false', 'oracle.net.CONNECT_TIMEOUT': '15000' }, javaHome: 'C:\\Program Files\\Java\\jdk-21', jvmOptions: ['-Duser.timezone=UTC'], enabled: true, createdAt: 0, status: 'ready',
    },
    {
      id: 'jdbc-custom-dm8-813', familyId: 'custom-dm8', presetId: 'generic', driverClass: DM.driverClass, driverVersion: DM.driverVersion, driverTitle: DM.title,
      jars: [{ path: 'D:\\jdbc\\DmJdbcDriver18.jar', digest: 'd4'.repeat(32), size: 1_703_920, name: 'DmJdbcDriver18.jar' }],
      urlTemplate: 'jdbc:dm://{host}:{port}', defaultPort: 5236,
      properties: { schema: 'SYSDBA', connectTimeout: '15000' }, jvmOptions: [], enabled: true, createdAt: 0, status: 'ready',
    },
    {
      id: 'jdbc-custom-tidb-840', familyId: 'custom-tidb', presetId: 'mysql', driverClass: CONNECTOR_J.driverClass, driverVersion: CONNECTOR_J.driverVersion, driverTitle: CONNECTOR_J.title,
      jars: [{ path: 'D:\\jdbc\\mysql-connector-j-8.4.0.jar', digest: 'e5'.repeat(32), size: 2_541_208, name: 'mysql-connector-j-8.4.0.jar' }],
      urlTemplate: MYSQL_TEMPLATE, defaultPort: 4000,
      properties: { useCursorFetch: 'true', useServerPrepStmts: 'false' }, jvmOptions: [], enabled: true, createdAt: 0, status: 'needs-confirm',
    },
  ],
  providerInstalled: true,
  java: { source: 'common-dir', javaHome: 'C:\\Program Files\\Eclipse Adoptium\\jdk-17.0.13.11-hotspot', vendor: 'Temurin', version: '17.0.13', ok: true },
  javaSettings: { mode: 'auto', maxHeapMb: 512, idleMinutes: 5 },
  // One process per driver group: the Oracle driver overrides the Java directory and the JVM options,
  // so it never shares with the others; the two Connector/J drivers differ in family, so they split too.
  jvms: [
    { key: 'postgresql|org.postgresql.Driver|42.7.4', driverIds: ['jdbc-postgresql-4274'], state: 'running', pid: 48212, rssMb: 84 },
    { key: 'oracle|oracle.jdbc.OracleDriver|23.5.0|jdk-21|tz', driverIds: ['jdbc-oracle-2350'], state: 'running', pid: 48300, rssMb: 91 },
  ],
}
