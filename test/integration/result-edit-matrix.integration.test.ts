/**
 * Real result-set editing through the Host application services. Each target runs the full
 * resolve -> preview -> apply -> read-back path against an actual server, then forces a stale
 * optimistic predicate on the second statement of one batch and proves the first statement was
 * rolled back too.
 *
 * Native and JDBC connections share this test. JDBC drivers are installed through the same
 * inspect -> test-load -> save registry flow as the UI. A final custom JDBC target deliberately
 * uses the generic preset and JDBC DatabaseMetaData instead of reusing PostgreSQL knowledge.
 *
 * Gated by the usual real-database variables:
 *   DC_MYSQL_URL  DC_PG17_URL  DC_ORACLE_URL  DC_OB_URL  DC_OB_ORACLE_URL
 * JDBC JARs default to node_modules/.cache/dsh-dc/{mysql-connector-j-8.4.0,postgresql-42.7.4,
 * ojdbc11-23.5.0.24.07,oceanbase-client-2.4.18}.jar, with DC_JDBC_*_JAR / DC_OB_JDBC_JAR overrides.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CellValue, EditOperation, JdbcProvider } from '@dsh-data-center/driver-sdk/wire'
import type { DriverContribution } from '@dsh-data-center/driver-sdk/runtime'
import { DriverCatalog } from '../../packages/data-center/src/host/catalog.ts'
import { createFeatureRegistry } from '../../packages/data-center/src/host/features/index.ts'
import { DEFAULT_RUNTIME_CONFIG, type Config, type RuntimeConfig } from '../../packages/data-center/src/host/config.ts'
import { createJdbcProviderSlot } from '../../packages/data-center/src/host/jdbc-slot.ts'
import { RuntimeKernel } from '../../packages/data-center/src/host/kernel.ts'
import { MemoryCredentialStore } from '../../packages/data-center/src/host/storage/credentials.ts'
import type { JdbcDriverInput, ResultEditBinding } from '../../packages/data-center/src/shared/types.ts'
import { createJdbcProvider } from '../../packages/driver-jdbc/src/provider.ts'
import { JDBC_PRESETS, type JdbcPresetId } from '../../packages/driver-jdbc/src/presets.ts'
import { contribution as mysqlContribution } from '../../packages/driver-mysql/src/index.ts'
import { contribution as oceanBaseContribution } from '../../packages/driver-oceanbase/src/index.ts'
import { contribution as oracleContribution } from '../../packages/driver-oracle/src/index.ts'
import { contribution as postgresContribution } from '../../packages/driver-postgres/src/index.ts'
import { MemoryStorageDomain } from '../helpers/memory-storage.ts'

type Engine = 'mysql' | 'postgresql' | 'oracle' | 'oceanbase-mysql' | 'oceanbase-oracle'
type SupportedBinding = Extract<ResultEditBinding, { supported: true }>

interface TargetBase {
  readonly key: string
  readonly name: string
  readonly engine: Engine
  readonly env: string
}

interface NativeTarget extends TargetBase {
  readonly mode: 'native'
  readonly driverId: string
  readonly productId: string
  readonly contribution: DriverContribution
}

interface JdbcTarget extends TargetBase {
  readonly mode: 'jdbc'
  readonly presetId: JdbcPresetId
  readonly familyId?: 'mysql' | 'postgres' | 'oracle' | 'oceanbase-mysql' | 'oceanbase-oracle'
  readonly familyLabel?: { readonly zh: string; readonly en: string }
  readonly jarEnv: string
  readonly cachedJar: string
  readonly urlTemplate?: string
  readonly defaultPort?: number
  readonly properties?: Readonly<Record<string, string>>
}

type Target = NativeTarget | JdbcTarget

const CACHE_DIR = fileURLToPath(new URL('../../node_modules/.cache/dsh-dc/', import.meta.url))
const TARGETS: readonly Target[] = [
  {
    key: 'native-mysql', name: 'MySQL 8.4 · 内嵌驱动', engine: 'mysql', env: 'DC_MYSQL_URL', mode: 'native',
    driverId: 'mysql2', productId: 'mysql', contribution: mysqlContribution,
  },
  {
    key: 'jdbc-mysql', name: 'MySQL 8.4 · JDBC 驱动', engine: 'mysql', env: 'DC_MYSQL_URL', mode: 'jdbc',
    presetId: 'mysql', familyId: 'mysql', jarEnv: 'DC_JDBC_MYSQL_JAR', cachedJar: 'mysql-connector-j-8.4.0.jar',
  },
  {
    key: 'native-postgresql', name: 'PostgreSQL 17 · 内嵌驱动', engine: 'postgresql', env: 'DC_PG17_URL', mode: 'native',
    driverId: 'postgres', productId: 'postgres', contribution: postgresContribution,
  },
  {
    key: 'jdbc-postgresql', name: 'PostgreSQL 17 · JDBC 驱动', engine: 'postgresql', env: 'DC_PG17_URL', mode: 'jdbc',
    presetId: 'postgresql', familyId: 'postgres', jarEnv: 'DC_JDBC_PG_JAR', cachedJar: 'postgresql-42.7.4.jar',
  },
  {
    key: 'jdbc-custom-generic', name: '自定义 JDBC 通用模式（真实 PostgreSQL）', engine: 'postgresql', env: 'DC_PG17_URL', mode: 'jdbc',
    presetId: 'generic', familyLabel: { zh: '自定义 PostgreSQL（通用 JDBC）', en: 'Custom PostgreSQL (generic JDBC)' },
    jarEnv: 'DC_JDBC_PG_JAR', cachedJar: 'postgresql-42.7.4.jar',
    urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}', defaultPort: 5432, properties: { sslmode: 'disable' },
  },
  {
    key: 'native-oracle', name: 'Oracle Free · 内嵌驱动（ROWID）', engine: 'oracle', env: 'DC_ORACLE_URL', mode: 'native',
    driverId: 'oracledb', productId: 'oracle', contribution: oracleContribution,
  },
  {
    key: 'jdbc-oracle', name: 'Oracle Free · JDBC 驱动（ROWID）', engine: 'oracle', env: 'DC_ORACLE_URL', mode: 'jdbc',
    presetId: 'oracle', familyId: 'oracle', jarEnv: 'DC_JDBC_ORACLE_JAR', cachedJar: 'ojdbc11-23.5.0.24.07.jar',
  },
  {
    key: 'native-oceanbase-mysql', name: 'OceanBase MySQL · 内嵌驱动', engine: 'oceanbase-mysql', env: 'DC_OB_URL', mode: 'native',
    driverId: 'oceanbase', productId: 'oceanbase-mysql', contribution: oceanBaseContribution,
  },
  {
    key: 'jdbc-oceanbase-mysql', name: 'OceanBase MySQL · JDBC 驱动', engine: 'oceanbase-mysql', env: 'DC_OB_URL', mode: 'jdbc',
    presetId: 'oceanbase-mysql', familyId: 'oceanbase-mysql', jarEnv: 'DC_OB_JDBC_JAR', cachedJar: 'oceanbase-client-2.4.18.jar',
  },
  {
    key: 'jdbc-oceanbase-oracle', name: 'OceanBase Oracle · JDBC 驱动（ROWID）', engine: 'oceanbase-oracle', env: 'DC_OB_ORACLE_URL', mode: 'jdbc',
    presetId: 'oceanbase-oracle', familyId: 'oceanbase-oracle', jarEnv: 'DC_OB_JDBC_JAR', cachedJar: 'oceanbase-client-2.4.18.jar',
  },
]

function jarOf(target: JdbcTarget): string | undefined {
  const explicit = process.env[target.jarEnv]
  const path = explicit !== undefined && explicit !== '' ? explicit : join(CACHE_DIR, target.cachedJar)
  return existsSync(path) ? path : undefined
}

function skipOf(target: Target): string | false {
  if ((process.env[target.env] ?? '') === '') return `${target.env} is not set`
  if (target.mode === 'jdbc' && jarOf(target) === undefined) {
    return `${target.jarEnv} is not set and ${target.cachedJar} is missing under node_modules/.cache/dsh-dc`
  }
  return false
}

interface KernelEnv {
  readonly kernel: RuntimeKernel
  close(): Promise<void>
}

async function openKernel(target: Target): Promise<KernelEnv> {
  const dir = mkdtempSync(join(tmpdir(), `dsh-dc-result-edit-${target.key}-`))
  const storage = new MemoryStorageDomain()
  const credentials = new MemoryCredentialStore()
  const catalog = new DriverCatalog(createFeatureRegistry())
  const slot = createJdbcProviderSlot()
  let provider: JdbcProvider | undefined
  let detachProvider: (() => void) | undefined
  if (target.mode === 'native') {
    await catalog.register(target.contribution)
  } else {
    provider = createJdbcProvider()
    detachProvider = slot.attach(provider)
  }
  const defaults = DEFAULT_RUNTIME_CONFIG
  const runtime: RuntimeConfig = {
    ...defaults,
    connections: { ...defaults.connections, connectTimeoutMs: 30_000 },
    query: { ...defaults.query, statementTimeoutMs: 30_000, runTimeoutMs: 120_000 },
  }
  const config = { runtime: { get: () => runtime } } as unknown as Config
  const ctx = {
    storageDomain: storage,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get(name: string) {
      if (name === 'credentials') return credentials
      if (name === 'dataCenterJdbc') return slot
      if (name === 'dshHomePath') return (...parts: string[]) => join(dir, ...parts)
      return undefined
    },
    on() { return () => undefined },
  }
  let kernel: RuntimeKernel
  try {
    kernel = await RuntimeKernel.open(ctx as never, config, catalog)
  } catch (error) {
    detachProvider?.()
    await provider?.shutdown?.().catch(() => undefined)
    await catalog.shutdown().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return {
    kernel,
    async close() {
      await kernel.shutdown().catch(() => undefined)
      detachProvider?.()
      await provider?.shutdown?.().catch(() => undefined)
      await catalog.shutdown().catch(() => undefined)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

interface Endpoint {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password: string
  readonly path: string
}

function endpointOf(target: Target): Endpoint {
  const parsed = new URL(process.env[target.env]!)
  const defaultPort = target.engine === 'mysql' ? 3306 : target.engine === 'postgresql' ? 5432 : target.engine === 'oracle' ? 1521 : target.engine === 'oceanbase-oracle' ? 2881 : 2881
  return {
    host: parsed.hostname,
    port: Number(parsed.port || defaultPort),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    path: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')),
  }
}

interface Connection {
  readonly driverId: string
  readonly productId: string
  readonly options: Record<string, string | number>
  readonly secrets: Record<string, string>
  readonly namespace: readonly string[]
  readonly schema?: string
  readonly table: string
  readonly rowid: boolean
}

async function registerJdbcDriver(kernel: RuntimeKernel, target: JdbcTarget, actor: { kind: 'user'; id: string }): Promise<{ driverId: string; productId: string }> {
  const jar = jarOf(target)!
  const inspected = await kernel.jdbc.inspect({ jars: [jar], presetId: target.presetId }, actor)
  const preset = JDBC_PRESETS[target.presetId]
  const input: JdbcDriverInput = {
    ...(target.familyId === undefined ? {} : { familyId: target.familyId }),
    ...(target.familyLabel === undefined ? {} : { familyLabel: target.familyLabel }),
    presetId: target.presetId,
    driverClass: inspected.driverClass,
    driverVersion: inspected.driverVersion,
    driverTitle: inspected.driverTitle,
    jars: inspected.jars,
    urlTemplate: target.urlTemplate ?? preset.urlTemplate,
    ...(target.defaultPort ?? preset.defaultPort) === undefined ? {} : { defaultPort: target.defaultPort ?? preset.defaultPort },
    properties: { ...preset.propertyDefaults, ...(target.properties ?? {}) },
    jvmOptions: [],
  }
  const before = new Set((await kernel.jdbc.settings()).drivers.map((driver) => driver.id))
  const loaded = await kernel.jdbc.testLoad({ input, ticket: inspected.ticket, candidateId: inspected.candidateId }, actor)
  assert.equal(loaded.ok, true, `${target.name}: the JDBC driver must load in the test JVM`)
  const view = await kernel.jdbc.save({ input, ticket: inspected.ticket, candidateId: inspected.candidateId }, actor)
  const saved = view.drivers.find((driver) => !before.has(driver.id))
  assert.ok(saved, `${target.name}: the saved driver is returned by the Host`)
  return { driverId: saved.id, productId: saved.familyId }
}

function randomTable(target: Target): string {
  const suffix = Math.random().toString(36).slice(2, 8)
  return target.engine === 'oracle' || target.engine === 'oceanbase-oracle' ? `DC_RE_${suffix.toUpperCase()}` : `dc_re_${suffix}`
}

async function connectionOf(kernel: RuntimeKernel, target: Target, actor: { kind: 'user'; id: string }): Promise<Connection> {
  const endpoint = endpointOf(target)
  const secrets: Record<string, string> = endpoint.password === '' ? {} : { password: endpoint.password }
  const table = randomTable(target)
  const jdbc = target.mode === 'jdbc'
  let driverId: string
  let productId: string
  let options: Record<string, string | number>
  let namespace: readonly string[]
  let schema: string | undefined
  let rowid = false

  if (target.engine === 'mysql') {
    driverId = jdbc ? (await registerJdbcDriver(kernel, target, actor)).driverId : target.driverId
    productId = jdbc ? target.familyId! : target.productId
    options = { host: endpoint.host, port: endpoint.port, user: endpoint.user, database: endpoint.path, ...(jdbc ? {} : { tls: 'prefer' }) }
    namespace = [endpoint.path]
  } else if (target.engine === 'postgresql') {
    if (target.mode === 'native') {
      driverId = target.driverId
      productId = target.productId
    } else {
      const registered = await registerJdbcDriver(kernel, target, actor)
      driverId = registered.driverId
      productId = registered.productId
    }
    schema = 'public'
    options = { host: endpoint.host, port: endpoint.port, user: endpoint.user, database: endpoint.path, schema, ...(jdbc ? {} : { ssl: 'disabled' }) }
    namespace = [schema]
  } else if (target.engine === 'oracle') {
    if (target.mode === 'native') {
      driverId = target.driverId
      productId = target.productId
    } else {
      const registered = await registerJdbcDriver(kernel, target, actor)
      driverId = registered.driverId
      productId = registered.productId
    }
    schema = endpoint.user.toUpperCase()
    options = { host: endpoint.host, port: endpoint.port, user: endpoint.user, service: endpoint.path, schema, ...(jdbc ? {} : { tls: 'disabled' }) }
    namespace = [schema]
    rowid = true
  } else {
    // OceanBase: the native pack only implements MySQL mode; Oracle mode is always JDBC.
    const at = endpoint.user.indexOf('@')
    const user = at >= 0 ? endpoint.user.slice(0, at) : endpoint.user
    const tenant = at >= 0 ? endpoint.user.slice(at + 1) : (process.env.DC_OB_TENANT ?? (target.engine === 'oceanbase-oracle' ? 'oracle' : 'test'))
    if (target.mode === 'native') {
      driverId = target.driverId
      productId = target.productId
    } else {
      const registered = await registerJdbcDriver(kernel, target, actor)
      driverId = registered.driverId
      productId = registered.productId
    }
    const database = endpoint.path || (target.engine === 'oceanbase-oracle' ? user.toUpperCase() : 'test')
    options = {
      access: 'observer', host: endpoint.host, port: endpoint.port, user, tenant, database,
      ...(target.mode === 'native' ? { tls: 'disabled' } : {}),
    }
    namespace = [database]
    if (target.engine === 'oceanbase-oracle') {
      schema = database
      rowid = true
    }
  }

  const saved = await kernel.connectionService.save({
    name: `结果集编辑 ${target.name}`, driverId, productId, options, secrets, readOnly: false,
  })
  return { driverId: saved.id, productId, options, secrets, namespace, ...(schema === undefined ? {} : { schema }), table, rowid }
}

function textOf(cell: CellValue | undefined): string {
  if (cell === undefined) return ''
  switch (cell.kind) {
    case 'text': case 'number': case 'int64': case 'decimal': return String(cell.value)
    case 'bool': return String(cell.value)
    case 'null': return 'NULL'
    case 'temporal': return cell.value
    default: return cell.kind
  }
}

function numberCell(cell: CellValue | undefined, value: number): CellValue {
  assert.ok(cell)
  switch (cell.kind) {
    case 'int64': return { kind: 'int64', value: String(value) }
    case 'number': return { kind: 'number', value }
    case 'decimal': return { kind: 'decimal', value: String(value), scale: cell.scale ?? 0 }
    default: throw new Error(`The primary-key cell has an unexpected kind: ${cell.kind}`)
  }
}

function physicalColumn(binding: SupportedBinding, name: string): string {
  const column = binding.columns.find((entry) => entry.columnName.toLowerCase() === name.toLowerCase())
  assert.ok(column, `result binding maps physical column ${name}`)
  return column.columnName
}

function expectedOf(binding: SupportedBinding, row: readonly CellValue[]): Record<string, CellValue> {
  return Object.fromEntries(binding.columns.map((column) => [column.columnName, row[column.resultIndex]!]))
}

function keyOf(binding: SupportedBinding, row: readonly CellValue[]): Record<string, CellValue> {
  const key: Record<string, CellValue> = {}
  for (const identity of binding.description.rowIdentity.columns) {
    const mapped = binding.columns.find((column) => column.columnName.toLowerCase() === identity.toLowerCase())
    assert.ok(mapped, `row identity ${identity} is present in the result projection`)
    key[identity] = row[mapped.resultIndex]!
  }
  return key
}

function updateOperation(binding: SupportedBinding, row: readonly CellValue[], value: string): Extract<EditOperation, { kind: 'update' }> {
  return {
    kind: 'update',
    key: keyOf(binding, row),
    values: { [physicalColumn(binding, 'name')]: { kind: 'text', value } },
    expected: expectedOf(binding, row),
  }
}

function deleteOperation(binding: SupportedBinding, row: readonly CellValue[]): Extract<EditOperation, { kind: 'delete' }> {
  return { kind: 'delete', key: keyOf(binding, row), expected: expectedOf(binding, row) }
}

function insertOperation(binding: SupportedBinding, firstRow: readonly CellValue[], rowid: boolean): Extract<EditOperation, { kind: 'insert' }> {
  const values: Record<string, CellValue> = { [physicalColumn(binding, 'name')]: { kind: 'text', value: 'new-row' } }
  if (!rowid) {
    const id = binding.columns.find((column) => column.columnName.toLowerCase() === 'id')
    assert.ok(id, 'primary-key result includes id')
    values[physicalColumn(binding, 'id')] = numberCell(firstRow[id.resultIndex], 3)
  }
  return { kind: 'insert', values }
}

async function runTarget(target: Target): Promise<void> {
  const env = await openKernel(target)
  const { kernel } = env
  const actor = { kind: 'user' as const, id: `result-edit-${target.key}` }
  let created = false
  let table = ''
  let dropSql = ''
  let execute: (sql: string) => Promise<Awaited<ReturnType<RuntimeKernel['queryRuntime']['waitForTerminal']>>>
  try {
    const connection = await connectionOf(kernel, target, actor)
    table = connection.table
    const saved = (await kernel.connectionService.list()).find((entry) => entry.name === `结果集编辑 ${target.name}`)
    assert.ok(saved, `${target.name}: the connection is persisted`)
    const targetRef = { connectionId: saved.id, expectedRevision: saved.revision, namespace: [...connection.namespace] }
    execute = async (sql: string) => {
      const started = await kernel.query.startRun({ target: targetRef, sql }, actor)
      const terminal = await kernel.queryRuntime.waitForTerminal(started.runId, actor)
      assert.equal(terminal.state, 'completed', `${target.name}: ${sql}: ${terminal.terminal?.error?.message ?? terminal.state}`)
      return terminal
    }
    const select = async (sql: string): Promise<{ columns: string[]; rows: readonly (readonly CellValue[])[] }> => {
      const terminal = await execute(sql)
      const resultId = terminal.resultIds[0]
      assert.ok(resultId, `${target.name}: SELECT returned a result id`)
      const page = await kernel.query.page({ resultId, offset: 0, limit: 100 }, actor)
      await kernel.query.releaseResult({ resultId }, actor)
      return { columns: page.result.columns.map((column) => column.name), rows: page.rows }
    }

    const oracleSyntax = target.engine === 'oracle' || target.engine === 'oceanbase-oracle'
    if (connection.rowid) {
      await execute(`CREATE TABLE ${table} (name VARCHAR2(64) NOT NULL, note VARCHAR2(64) DEFAULT 'def')`)
      dropSql = `DROP TABLE ${table} PURGE`
    } else {
      await execute(`CREATE TABLE ${table} (id INT PRIMARY KEY, name VARCHAR(64) NOT NULL, note VARCHAR(64) DEFAULT 'def')`)
      dropSql = `DROP TABLE ${table}`
    }
    created = true
    if (connection.rowid) {
      await execute(`INSERT INTO ${table} (name) VALUES ('old-a')`)
      await execute(`INSERT INTO ${table} (name) VALUES ('old-b')`)
    } else {
      await execute(`INSERT INTO ${table} (id, name) VALUES (1, 'old-a')`)
      await execute(`INSERT INTO ${table} (id, name) VALUES (2, 'old-b')`)
    }

    const sql = connection.rowid
      ? `SELECT name, ROWID AS rid FROM ${table} ORDER BY name`
      : `SELECT id, name FROM ${table} ORDER BY id`
    const initial = await select(sql)
    assert.equal(initial.rows.length, 2)
    const binding = await kernel.edit.resolveResult({ target: targetRef, sql, columns: initial.columns })
    assert.equal(binding.supported, true, `${target.name}: ${binding.supported ? '' : binding.reason}`)
    if (!binding.supported) return
    assert.equal(binding.requiresIdentityConfirmation, false)
    assert.equal(binding.description.rowIdentity.kind, connection.rowid ? 'rowid' : 'primary-key')

    const preview = await kernel.edit.previewBatch({
      target: targetRef,
      object: binding.object,
      operations: [
        updateOperation(binding, initial.rows[0]!, 'new-a'),
        deleteOperation(binding, initial.rows[1]!),
        insertOperation(binding, initial.rows[0]!, connection.rowid),
      ],
    })
    const applied = await kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest })
    assert.deepEqual(applied, { applied: true, affectedRows: 3, replayed: false })

    const after = await select(`SELECT name, note FROM ${table} ORDER BY name`)
    assert.deepEqual(after.rows.map((row) => [textOf(row[0]), textOf(row[1])]), [
      ['new-a', 'def'],
      ['new-row', 'def'],
    ], `${target.name}: update, delete and defaulted insert all committed once`)

    // Two updates in one preview: the first matches, the second deliberately does not. The Host
    // must reject the affected-row mismatch and roll the already-executed first update back.
    const current = await select(sql)
    assert.equal(current.rows.length, 2)
    const first = updateOperation(binding, current.rows[0]!, 'rollback-a')
    const second = updateOperation(binding, current.rows[1]!, 'should-not-commit')
    const stale: Extract<EditOperation, { kind: 'update' }> = {
      ...second,
      expected: { ...second.expected, [physicalColumn(binding, 'name')]: { kind: 'text', value: 'stale-value' } },
    }
    const conflict = await kernel.edit.previewBatch({ target: targetRef, object: binding.object, operations: [first, stale] })
    await assert.rejects(
      () => kernel.edit.apply({ previewId: conflict.previewId, digest: conflict.digest }),
      (error: unknown) => {
        const failure = error as { code?: string; details?: { statement?: number; expected?: number; actual?: number } }
        assert.equal(failure.code, 'database/edit-conflict')
        assert.equal(failure.details?.statement, 1)
        assert.equal(failure.details?.expected, 1)
        assert.equal(failure.details?.actual, 0)
        return true
      },
      `${target.name}: the stale second update must fail the batch`,
    )
    const rolledBack = await select(`SELECT name, note FROM ${table} ORDER BY name`)
    assert.deepEqual(rolledBack.rows.map((row) => [textOf(row[0]), textOf(row[1])]), [
      ['new-a', 'def'],
      ['new-row', 'def'],
    ], `${target.name}: the first update was rolled back with the stale statement`)
    assert.equal(oracleSyntax, connection.rowid, 'Oracle-family tables use the ROWID identity path')
  } finally {
    if (created) await execute!(dropSql).catch(() => undefined)
    await env.close()
  }
}

for (const target of TARGETS) {
  test(`real result editing: ${target.name}`, { skip: skipOf(target), timeout: 180_000 }, async () => {
    await runTarget(target)
  })
}
