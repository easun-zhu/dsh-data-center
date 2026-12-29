/**
 * The manifest of one JDBC pack (design §7): built from the saved configuration and its preset.
 * One product per pack — the database type (`familyId`) — whose connection form is the URL
 * template's placeholders. The features declared here are exactly the facets the session
 * implements: the generic depth (execute / cancel / cursor continuation with next-result-set /
 * managed transactions / DatabaseMetaData catalog / primary-key editing) plus, when the preset
 * reuses a native pack's knowledge, that pack's deeper catalog, planner and sessions.
 */
import type { DriverManifest, FieldSpec, NamespaceLevel, ProductManifest, SecretSlotSpec, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { productBadgeIcon } from '@dsh-data-center/driver-sdk/wire'
import type { JdbcDriverConfig } from '@dsh-data-center/driver-sdk/wire'
import { oceanBaseCredentialFields } from '@dsh-data-center/database-kit/oceanbase'
import { authoringOf } from './dialect.ts'
import { isOceanBasePreset, reuseOf, type JdbcPreset } from './presets.ts'

type BadgedPreset = 'mysql' | 'postgresql' | 'oracle' | 'oceanbase-mysql' | 'oceanbase-oracle'
export const JDBC_PRODUCT_BADGES: Readonly<Record<BadgedPreset, { readonly code: string; readonly color: string }>> = {
  mysql: { code: 'MY', color: '#00758F' }, postgresql: { code: 'PG', color: '#336791' }, oracle: { code: 'OR', color: '#C74634' },
  'oceanbase-mysql': { code: 'OB', color: '#0A6EBD' }, 'oceanbase-oracle': { code: 'OB', color: '#0A6EBD' },
}

const LABELS: Readonly<Record<'mysql' | 'postgresql' | 'oracle', { readonly zh: string; readonly en: string }>> = {
  mysql: { zh: '数据库', en: 'Database' }, postgresql: { zh: '数据库', en: 'Database' }, oracle: { zh: 'Schema', en: 'Schema' },
}

function fieldsFor(preset: JdbcPreset, config: JdbcDriverConfig): FieldSpec[] {
  const template = config.urlTemplate
  const fields: FieldSpec[] = []
  if (template.includes('{host}')) fields.push({
    key: 'host', label: { zh: '主机', en: 'Host' }, kind: 'text', role: 'host', required: true, default: 'localhost',
    help: { zh: '数据库服务器地址；填进 URL 模板的 {host}。', en: 'The database server; fills {host} in the URL template.' },
  })
  if (template.includes('{port}')) fields.push({
    key: 'port', label: { zh: '端口', en: 'Port' }, kind: 'integer', role: 'port', min: 1, max: 65_535,
    ...(isOceanBasePreset(preset)
      ? { required: false, placeholder: '直连 2881 / ODP 2883' }
      : config.defaultPort === undefined ? { required: true } : { default: config.defaultPort }),
    help: isOceanBasePreset(preset)
      ? {
          zh: 'OceanBase SQL 端口：直连 OBServer 默认 2881，经 ODP / OBProxy 通常 2883（以部署为准）。',
          en: 'OceanBase SQL port: 2881 for direct OBServer, usually 2883 through ODP / OBProxy (use your deployment value).',
        }
      : { zh: '服务器端口；填进 URL 模板的 {port}。', en: 'The server port; fills {port} in the URL template.' },
  })
  if (template.includes('{service}')) fields.push({
    key: 'service', label: { zh: '服务名', en: 'Service name' }, kind: 'text', role: 'service', required: true,
    help: { zh: 'Oracle 服务名；填进 URL 模板的 {service}。', en: 'The Oracle service name; fills {service} in the URL template.' },
  })
  if (template.includes('{database}')) fields.push({
    key: 'database', label: preset.id === 'oceanbase-oracle' ? { zh: '默认 Schema', en: 'Default schema' } : { zh: '数据库', en: 'Database' },
    kind: 'text', role: 'database', required: preset.databaseOptional !== true,
    help: preset.databaseOptional === true
      ? preset.namespaceIsDatabase === true
        ? { zh: '可留空；留空时每个 SQL 标签都要先在工具栏选择数据库才能执行。', en: 'Optional; when empty, choose a database in the toolbar before running a SQL tab.' }
        : preset.id === 'oceanbase-oracle'
          ? { zh: '可留空；留空时使用登录用户的默认 Schema，SQL 标签可在工具栏另选 Schema。', en: 'Optional; when empty the login user default schema applies, and a SQL tab may pick another schema.' }
        : { zh: '可留空；留空时使用 JDBC 驱动的默认数据库（PostgreSQL 为与用户名同名的数据库）。', en: 'Optional; when empty the JDBC driver uses its default database (PostgreSQL: the database named after the user).' }
      : { zh: '连接时打开的数据库；也是对象浏览的默认命名空间。', en: 'The database opened by the connection; also the default namespace for browsing objects.' },
  })
  if (isOceanBasePreset(preset)) {
    fields.push(...oceanBaseCredentialFields())
  } else {
    fields.push({
      key: 'user', label: { zh: '用户名', en: 'User' }, kind: 'text', role: 'user', required: template.includes('{user}'),
      help: { zh: '登录用户；同时作为连接属性 user 传给驱动。', en: 'The login user; also passed to the driver as the user property.' },
    })
    fields.push({
      key: 'schema', label: { zh: '默认 Schema', en: 'Default schema' }, kind: 'text',
      ...(preset.id === 'postgresql' || preset.id === 'oracle' ? { role: 'database' as const } : {}),
      ...(preset.id === 'postgresql' ? { default: 'public' } : {}),
      help: preset.id === 'oracle'
        ? { zh: '默认 Schema；连接时用 CURRENT_SCHEMA 切换，不改变连接用户。', en: 'Default schema applied with CURRENT_SCHEMA; the login user is unchanged.' }
        : { zh: '对象浏览的默认 schema（留空用数据库 / 用户默认值）。', en: 'The schema browsed by default (empty uses the database / user default).' },
    })
  }
  if (preset.propertyAllowlist.length > 0) fields.push({
    key: 'properties', label: { zh: '连接属性', en: 'Connection properties' }, kind: 'keyValue',
    help: {
      zh: `附加 JDBC 连接属性（每行 key=value）。允许：${preset.propertyAllowlist.join(', ')}`,
      en: `Extra JDBC connection properties (one key=value per line). Allowed: ${preset.propertyAllowlist.join(', ')}`,
    },
  })
  return fields
}

const SECRET_SLOTS: readonly SecretSlotSpec[] = [{ key: 'password', label: { zh: '密码', en: 'Password' }, required: false }]

function namespacesFor(preset: JdbcPreset, config: JdbcDriverConfig): readonly NamespaceLevel[] {
  // PostgreSQL's namespace is its schema, as in the native pack; the connection's database is
  // opened by the URL and is not the target namespace.
  if (preset.id === 'postgresql') return [{ key: 'schema', label: { zh: '模式', en: 'Schema' } }]
  // Oracle's URL carries the service name, not a database: the target namespace is a schema and
  // the runtime applies it with ALTER SESSION SET CURRENT_SCHEMA, exactly like the native pack.
  if (preset.id === 'oracle') return [{ key: 'schema', label: { zh: '模式', en: 'Schema' } }]
  // OceanBase Oracle mode names its schema in the URL; the manifest field is `database` and the
  // target namespace is that same schema once a SQL tab picks one.
  if (preset.id === 'oceanbase-oracle') return [{ key: 'database', label: { zh: '模式', en: 'Schema' } }]
  if (!config.urlTemplate.includes('{database}')) return []
  const label = preset.id === 'oceanbase-mysql' ? { zh: '数据库', en: 'Database' } : LABELS[preset.id as 'mysql' | 'postgresql' | 'oracle']
  return [{ key: 'database', label: label ?? { zh: '数据库', en: 'Database' }, required: true }]
}

/** The features the session implements for the preset; the native-pack reuse adds its own when the adapters exist. */
export function featuresFor(preset: JdbcPreset, reuse: { readonly catalogDdl: boolean; readonly planner: boolean; readonly sessions: boolean }): NonNullable<ProductManifest['features']> {
  const oracleRowId = preset.reuse === 'oracle' ? ['ROWID'] : undefined
  return {
    'query.execute': { available: true, limits: { paramModes: ['in', 'out', 'inout'] } },
    'query.cancel': { available: true, limits: { mode: 'protocol' } },
    'result.continue': { available: true, limits: { mode: 'cursor', nextResultSet: true } },
    'transaction.managed': {
      available: true,
      limits: { isolations: [...preset.transaction.isolations], savepoints: preset.transaction.savepoints, readOnlyBegin: preset.transaction.readOnlyBegin },
    },
    'catalog.browse': { available: true, limits: { namespaces: configHasNamespaces(preset) } },
    'catalog.search': { available: true },
    'catalog.routines': { available: true },
    'data.edit': {
      available: true,
      limits: {
        batchInsert: preset.features.editBatch === true,
        ...(oracleRowId === undefined ? {} : { rowidAliases: oracleRowId }),
      },
    },
    ...(reuse.catalogDdl ? { 'catalog.ddl': { available: true } } : {}),
    ...(reuse.planner ? {
      // MySQL / PostgreSQL can bind parameters through their EXPLAIN protocol; the Oracle-family
      // planner rejects parameterised EXPLAIN because EXPLAIN PLAN / direct EXPLAIN cannot bind.
      'planner.estimated': { available: true, limits: { params: preset.reuse !== 'oracle' } },
      'planner.analyze': { available: true, limits: { params: preset.reuse !== 'oracle' } },
    } : {}),
    ...(reuse.sessions ? {
      'session.list': { available: true },
      // Oracle's native sessions facet only terminates (ALTER SYSTEM KILL SESSION); MySQL and PostgreSQL also cancel the running statement.
      'session.kill': { available: true, limits: { modes: preset.id === 'oracle' || preset.id === 'oceanbase-oracle' ? ['terminate'] : ['cancel', 'terminate'] } },
    } : {}),
  }
}

function configHasNamespaces(preset: JdbcPreset): boolean { return preset.id === 'oracle' || preset.urlTemplate.includes('{database}') }

export function productLabelOf(config: JdbcDriverConfig, preset: JdbcPreset): ProductManifest['label'] {
  if (config.familyLabel !== undefined) return config.familyLabel
  if (preset.id === 'oceanbase-mysql') return { zh: 'OceanBase（MySQL 模式 · JDBC）', en: 'OceanBase (MySQL mode · JDBC)' }
  if (preset.id === 'oceanbase-oracle') return { zh: 'OceanBase（Oracle 模式 · JDBC）', en: 'OceanBase (Oracle mode · JDBC)' }
  return { zh: `${preset.label}（JDBC）`, en: `${preset.label} (JDBC)` }
}

export interface ManifestOptions {
  /** Which native-pack facets the session can reuse (false until the adapters are attached). */
  readonly reuse?: { readonly catalogDdl: boolean; readonly planner: boolean; readonly sessions: boolean }
  readonly authoring?: SqlAuthoringProfile
}

export function manifestFor(config: JdbcDriverConfig, preset: JdbcPreset, options: ManifestOptions = {}): DriverManifest {
  const reuse = options.reuse ?? { catalogDdl: reuseOf(preset), planner: reuseOf(preset), sessions: reuseOf(preset) }
  const badge = JDBC_PRODUCT_BADGES[preset.id as BadgedPreset]
  const product: ProductManifest = {
    id: config.familyId as ProductManifest['id'],
    label: productLabelOf(config, preset),
    ...(badge === undefined ? {} : { icon: productBadgeIcon(badge.code, badge.color, { ring: true }) }),
    description: {
      zh: `通过 JDBC 驱动 ${config.driverTitle} ${config.driverVersion} 连接的 ${preset.label}；每个驱动组一个 JVM。`,
      en: `${preset.label} through the JDBC driver ${config.driverTitle} ${config.driverVersion}; one JVM per driver group.`,
    },
    namespaces: namespacesFor(preset, config),
    fields: fieldsFor(preset, config),
    secretSlots: SECRET_SLOTS,
    authoring: options.authoring ?? authoringOf(preset),
    features: featuresFor(preset, reuse),
  }
  return {
    apiVersion: 3,
    id: config.id as DriverManifest['id'],
    version: config.driverVersion,
    label: { zh: `${preset.label}（JDBC · ${config.driverTitle} ${config.driverVersion}）`, en: `${preset.label} (JDBC · ${config.driverTitle} ${config.driverVersion})` },
    products: [product],
  }
}
