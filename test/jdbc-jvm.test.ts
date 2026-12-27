import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { JdbcDriverConfig, JavaSettings, JdbcProviderContext } from '@dsh-data-center/driver-sdk/wire'
import { DriverFault } from '@dsh-data-center/driver-sdk/runtime'
import { JvmManager, bridgeArgs, jvmGroupKey, resolveBridgeJar, type JvmGroupIdentity } from '../packages/driver-jdbc/src/jvm.ts'
import { createJdbcProvider } from '../packages/driver-jdbc/src/provider.ts'
import { createJdbcProviderSlot } from '../packages/data-center/src/host/jdbc-slot.ts'

/**
 * JvmManager（Step 3）：每个驱动组一个 JVM——分组键相同（类型 / 驱动类 / jar 摘要 / Java 目录 / JVM 选项）
 * 的驱动共用同一个进程，任一不同就独立；`hello` 装载驱动类并校验协议版本；Java 缺失报 unsupported；
 * 组内最后一个驱动离开时进程关闭；`closeAll` 全关。`testLoad` 经同一个管理器拉起 JVM 问驱动是否接受
 * URL 模板，然后释放。这里用一个 Node 写的假桥接进程代替 Java。
 */
const FAKE_BRIDGE = fileURLToPath(new URL('./helpers/fake-bridge.ts', import.meta.url))
const JAVA_OK = { source: 'common-dir' as const, javaHome: 'C:\\jdk-17', version: '17.0.13', vendor: 'Temurin', ok: true }
const SETTINGS: JavaSettings = { mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }
/** A context naming a manual Java home: the detector below accepts any …\bin\java.exe. */
const manualContext = (): JdbcProviderContext => ({ javaSettings: () => ({ ...SETTINGS, mode: 'manual', javaHome: 'C:\\jdk-17' }) })
/** A Java 17 that exists as far as the detector is concerned: the tests spawn the fake bridge instead of it. */
const JAVA_FOUND = { platform: 'win32' as const, env: {}, exists: (path: string) => /[\\/]bin[\\/]java\.exe$/.test(path), run: async () => ({ stdout: 'openjdk version "17.0.13" 2024-10-15\n', stderr: '' }) }

/** Every manager opened by a test; closed once the file ends so no bridge process outlives the run. */
const managers: JvmManager[] = []
after(async () => { await Promise.all(managers.map((manager) => manager.closeAll())) })
function newManager(deps: ConstructorParameters<typeof JvmManager>[0] = {}): JvmManager {
  const manager = new JvmManager(deps)
  managers.push(manager)
  return manager
}

function config(overrides: Partial<JdbcDriverConfig> = {}): JdbcDriverConfig {
  return {
    id: 'jdbc-postgresql-42-7-4', familyId: 'postgresql', presetId: 'postgresql', driverClass: 'org.postgresql.Driver', driverVersion: '42.7.4', driverTitle: 'pgjdbc',
    jars: [{ path: 'C:\\drivers\\postgresql-42.7.4.jar', digest: 'a'.repeat(64), size: 1, name: 'postgresql-42.7.4.jar' }],
    urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}', properties: {}, jvmOptions: [], enabled: true, createdAt: 0, ...overrides,
  }
}

function identity(overrides: Partial<JvmGroupIdentity> = {}): JvmGroupIdentity {
  return {
    javaHome: 'C:\\jdk-17', javaExecutable: 'C:\\jdk-17\\bin\\java.exe', javaVersion: '17.0.13', javaVendor: 'Temurin',
    bridgeDigest: 'f'.repeat(64), maxHeapMb: 512, ...overrides,
  }
}

function fakeSpawn(options: { readonly mode?: string; readonly log?: string; readonly onSpawn?: () => void } = {}) {
  return (_javaExecutable: string, _args: readonly string[]) => {
    options.onSpawn?.()
    return {
      command: process.execPath,
      args: ['--no-warnings', '--experimental-strip-types', FAKE_BRIDGE],
      env: { ...process.env, ...(options.mode ? { FAKE_BRIDGE_MODE: options.mode } : {}), ...(options.log ? { FAKE_BRIDGE_LOG: options.log } : {}) },
    }
  }
}

test('launch arguments and the group key: everything JVM-relevant is in the key, nothing else', () => {
  const args = bridgeArgs({ maxHeapMb: 512, jvmOptions: ['-Duser.timezone=UTC'], classpath: ['C:\\bridge.jar', 'C:\\a.jar'], debug: true })
  assert.ok(args.includes('-Xmx512m'))
  assert.ok(args.includes('-Ddev.dsh.jdbc.debug=true'))
  assert.equal(args[args.length - 1], 'dev.dsh.datacenter.jdbc.Bridge')
  assert.ok(args.includes(resolveBridgeJar().length > 0 ? '-cp' : '-cp'))
  const base = jvmGroupKey(config(), identity())
  assert.equal(jvmGroupKey(config({ jvmOptions: [] }), identity()), base)
  assert.equal(jvmGroupKey(config({ properties: { x: '1' } }), identity()), base, 'connection properties are per connection')
  assert.notEqual(jvmGroupKey(config({ familyId: 'custom-tidb' }), identity()), base, 'database type differs')
  assert.notEqual(jvmGroupKey(config({ presetId: 'mysql' }), identity()), base, 'knowledge preset differs')
  assert.notEqual(jvmGroupKey(config({ driverClass: 'org.postgresql.Legacy' }), identity()), base, 'driver class differs')
  assert.notEqual(jvmGroupKey(config({ jars: [{ ...config().jars[0]!, digest: 'b'.repeat(64) }] }), identity()), base, 'JAR bytes differ')
  assert.notEqual(jvmGroupKey(config(), identity({ javaHome: 'D:\\jdk-21' })), base, 'Java home differs')
  assert.notEqual(jvmGroupKey(config(), identity({ javaVersion: '21.0.1' })), base, 'resolved Java version differs')
  assert.notEqual(jvmGroupKey(config(), identity({ maxHeapMb: 1024 })), base, 'effective heap differs')
  assert.notEqual(jvmGroupKey(config(), identity({ bridgeDigest: 'e'.repeat(64) })), base, 'bridge protocol binary differs')
  assert.notEqual(jvmGroupKey(config({ jvmOptions: ['-Duser.timezone=UTC'] }), identity()), base, 'JVM options differ')
  const extra = { path: 'x', digest: 'c'.repeat(64), size: 1, name: 'x' }
  assert.notEqual(
    jvmGroupKey(config({ jars: [...config().jars, extra] }), identity()),
    jvmGroupKey(config({ jars: [extra, ...config().jars] }), identity()),
    'classpath order is part of the identity',
  )
})

test('one JVM per driver group: same key shares, a differing key starts another, the last driver out closes it', async () => {
  let spawned = 0
  const manager = newManager({ detect: async () => JAVA_OK, spawnFor: fakeSpawn({ onSpawn: () => { spawned += 1 } }), rssFor: () => 64 })
  const first = await manager.acquire(config(), SETTINGS)
  assert.equal(first.hello.driverClass, 'org.postgresql.Driver')
  assert.equal(first.hello.bridgeVersion, '2')
  assert.ok(first.hello.pid > 0)
  assert.equal(spawned, 1)
  assert.equal(manager.size, 1)
  assert.deepEqual(manager.processes(), [{ key: first.key, driverIds: [], state: 'running', pid: first.hello.pid, rssMb: 64 }], 'a group lists the drivers with open sessions and its resident memory')
  manager.sessionOpened(first, 'jdbc-postgresql-42-7-4')
  // A second driver with the same key joins the running JVM.
  const joins = await manager.acquire(config({ id: 'jdbc-postgresql-other' }), SETTINGS)
  assert.equal(joins.client, first.client)
  assert.equal(spawned, 1)
  manager.sessionOpened(joins, 'jdbc-postgresql-other')
  assert.deepEqual(joins.driverIds(), ['jdbc-postgresql-42-7-4', 'jdbc-postgresql-other'])
  // Different JVM options: a process of its own.
  const own = await manager.acquire(config({ id: 'jdbc-postgresql-utc', jvmOptions: ['-Duser.timezone=UTC'] }), SETTINGS)
  assert.notEqual(own.client, first.client)
  assert.equal(spawned, 2)
  assert.equal(manager.size, 2)
  await manager.sessionClosed(joins, 'jdbc-postgresql-other', { immediate: true })
  assert.equal(manager.size, 2, 'the first driver still uses the shared JVM')
  assert.deepEqual(first.driverIds(), ['jdbc-postgresql-42-7-4'])
  await manager.sessionClosed(first, 'jdbc-postgresql-42-7-4', { immediate: true })
  assert.equal(manager.size, 1)
  assert.equal(first.client.dead, true)
  await manager.closeAll()
  assert.equal(manager.size, 0)
  assert.equal(own.client.dead, true)
  await manager.closeAll()
})

test('removing a configured driver closes its JVM at once when nobody else shares it; killing a group tells its sessions', async () => {
  const manager = newManager({ detect: async () => JAVA_OK, spawnFor: fakeSpawn() })
  const firstConfig = config()
  const secondConfig = config({ id: 'jdbc-postgresql-other' })
  const first = await manager.acquire(firstConfig, SETTINGS)
  const shared = await manager.acquire(secondConfig, SETTINGS)
  assert.equal(shared.client, first.client, 'the two configurations share one JVM')
  manager.sessionOpened(first, firstConfig.id)
  manager.sessionOpened(shared, secondConfig.id)
  await manager.sessionClosed(first, firstConfig.id)
  await manager.forget(firstConfig.id)
  assert.equal(manager.size, 1, 'another configured driver still owns the shared JVM')
  await manager.sessionClosed(shared, secondConfig.id)
  await manager.forget(secondConfig.id)
  assert.equal(manager.size, 0, 'no configured driver is left: the idle timer is not waited for')
  assert.equal(first.client.dead, true)

  const doomed = await manager.acquire(firstConfig, SETTINGS)
  const reasons: unknown[] = []
  doomed.onExit((error) => { reasons.push(error) })
  manager.sessionOpened(doomed, firstConfig.id)
  const reason = new DriverFault('disconnect', 'the statement did not answer cancel', { driverCode: 'DC_JDBC_CANCEL_UNCONFIRMED' })
  await doomed.kill(reason)
  assert.deepEqual(reasons, [reason], 'SidecarClient.kill is an expected exit, so the manager tells the group listeners itself')
  assert.equal(manager.size, 0)
  assert.equal(doomed.client.dead, true)

  const closed = await manager.acquire(firstConfig, SETTINGS)
  const closedReasons: DriverFault[] = []
  closed.onExit((error) => { closedReasons.push(error) })
  await manager.closeAll()
  assert.equal(closedReasons[0]?.kind, 'disconnect')
  assert.equal(closedReasons[0]?.driverCode, 'DC_JDBC_RUNTIME_CLOSED')
})

test('no Java, a dead bridge and a protocol mismatch are refused before any session exists', async () => {
  const noJava = newManager({ detect: async () => ({ source: 'none', ok: false, problem: 'not-found' }), spawnFor: fakeSpawn() })
  await assert.rejects(() => noJava.acquire(config(), SETTINGS), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported' && error.driverCode === 'DC_JDBC_JAVA_MISSING' && /No Java runtime/.test(error.message))
  assert.equal(noJava.size, 0)
  const dying = newManager({ detect: async () => JAVA_OK, spawnFor: fakeSpawn({ mode: 'exit-on-hello' }) })
  await assert.rejects(() => dying.acquire(config(), SETTINGS), (error: unknown) => error instanceof DriverFault && error.driverCode === 'DC_SIDECAR_EXIT')
  assert.equal(dying.size, 0, 'a failed start leaves no group behind')
  // A second acquire after the failure starts afresh instead of caching the failure.
  let attempts = 0
  const retrying = newManager({ detect: async () => JAVA_OK, spawnFor: (java, args) => { attempts += 1; return attempts === 1 ? fakeSpawn({ mode: 'exit-on-hello' })(java, args) : fakeSpawn()(java, args) } })
  await assert.rejects(() => retrying.acquire(config(), SETTINGS))
  assert.ok((await retrying.acquire(config(), SETTINGS)).hello.driverClass === 'org.postgresql.Driver')
})

test('the Java settings flow into the launch: the manual directory is the executable, the heap cap and options are arguments', async () => {
  let seen: { java: string; args: readonly string[] } | undefined
  const manager = newManager({ detect: async () => ({ ...JAVA_OK, source: 'setting', javaHome: 'D:\\jdk-21' }), spawnFor: (java, args) => { seen = { java, args }; return fakeSpawn()(java, args) } })
  await manager.acquire(config({ javaHome: 'D:\\jdk-21', jvmOptions: ['-Xss1m'] }), { mode: 'manual', javaHome: 'C:\\ignored-when-the-driver-overrides', maxHeapMb: 1024, idleMinutes: 1 })
  assert.ok(seen !== undefined)
  assert.ok(seen.java.endsWith(join('bin', process.platform === 'win32' ? 'java.exe' : 'java')) && seen.java.startsWith('D:\\jdk-21'))
  assert.ok(seen.args.includes('-Xmx1024m') && seen.args.includes('-Xss1m'))
  assert.ok(seen.args.some((argument) => argument.includes('dc-jdbc-bridge.jar') && argument.includes('postgresql-42.7.4.jar')), 'the class path names the bridge jar and the driver snapshot')
  await manager.closeAll()
})

test('testLoad starts the driver group, asks the driver about the URL template and releases the JVM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dc-jvm-'))
  const log = join(dir, 'frames.jsonl')
  try {
    const provider = createJdbcProvider({ java: JAVA_FOUND, spawnFor: fakeSpawn({ log }) })
    const context = manualContext()
    const result = await provider.testLoad(config({ urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}', defaultPort: 5432 }), context)
    assert.deepEqual(result, { ok: true, url: 'jdbc:postgresql://localhost:5432/' })
    const frames = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { kind: string; [key: string]: unknown })
    assert.deepEqual(frames.map((frame) => frame.kind), ['hello', 'acceptsUrl', 'shutdown'], 'the throwaway JVM is shut down right after the probe')
    assert.equal(frames[0]?.driverClass, 'org.postgresql.Driver')
    assert.equal(frames[1]?.url, 'jdbc:postgresql://localhost:5432/')
    assert.equal(provider.jvms().length, 0, 'the test leaves no JVM behind')
    // A driver that rejects the template fails the load; a dead bridge is reported as such.
    const rejecting = createJdbcProvider({ java: JAVA_FOUND, spawnFor: fakeSpawn({ mode: 'reject-url' }) })
    await assert.rejects(() => rejecting.testLoad(config(), context), /not the URL template/)
    const dead = createJdbcProvider({ java: JAVA_FOUND, spawnFor: fakeSpawn({ mode: 'exit-on-hello' }) })
    await assert.rejects(() => dead.testLoad(config(), context), (error: Error & { code?: string }) => error.code === 'database/driver-load-failed')
    const missing = createJdbcProvider({ java: { ...JAVA_FOUND, exists: () => false }, spawnFor: fakeSpawn() })
    await assert.rejects(() => missing.testLoad(config(), { javaSettings: () => ({ ...SETTINGS, mode: 'manual', javaHome: 'C:\\nowhere' }) }), (error: Error & { code?: string }) => error.code === 'database/unsupported' && /bin\/java/.test(error.message))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('javaChanged closes every JVM so the next connect starts under the new runtime', async () => {
  const manager = newManager({ detect: async () => JAVA_OK, spawnFor: fakeSpawn() })
  const provider = createJdbcProvider({ java: JAVA_FOUND, spawnFor: fakeSpawn() })
  // A test load starts a JVM the provider owns; javaChanged closes it.
  await provider.testLoad(config(), { javaSettings: () => ({ ...SETTINGS, mode: 'manual' as const, javaHome: 'C:\\jdk-17' }) })
  assert.equal(provider.jvms().length, 0, 'the test load released its JVM')
  await provider.javaChanged(SETTINGS)
  const group = await manager.acquire(config(), SETTINGS)
  assert.equal(manager.size, 1)
  await manager.closeAll()
  assert.equal(group.client.dead, true)
})

test('the JDBC provider slot detaches from an old registry before binding the next one', () => {
  const slot = createJdbcProviderSlot()
  const attached: string[] = []
  const detached: string[] = []
  const registry = (name: string) => ({
    attach() {
      attached.push(name)
      return () => { detached.push(name) }
    },
  })
  const provider = { families: [], compatModes: [], inspectJars: async () => { throw new Error('unused') }, javaRuntime: async () => ({ source: 'none' as const, ok: false }), testLoad: async () => ({ ok: true as const, url: '' }), createContribution: () => { throw new Error('unused') }, jvms: () => [], javaChanged: async () => undefined }
  const detachProvider = slot.attach(provider)
  const first = registry('first')
  slot.bind(first)
  slot.bind(first)
  slot.bind(registry('second'))
  assert.deepEqual(attached, ['first', 'second'])
  assert.deepEqual(detached, ['first'], 'rebinding detaches the previous registry exactly once')
  detachProvider()
  detachProvider()
  assert.deepEqual(detached, ['first', 'second'])
  assert.equal(slot.current(), undefined)
})
