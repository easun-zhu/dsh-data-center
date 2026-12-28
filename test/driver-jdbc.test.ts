import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { ZipReader, ZipFormatError } from '../packages/driver-jdbc/src/zip-reader.ts'
import { inspectJars, inspectionVersion, jdbcPackDigest, parseManifest, pickDriverClass, serviceLoaderClasses } from '../packages/driver-jdbc/src/jar-inspect.ts'
import { commonJavaHomes, detectJava, javaExecutableOf, javaOnPath, parseJavaVendor, parseJavaVersion } from '../packages/driver-jdbc/src/java-detect.ts'
import { createJdbcProvider } from '../packages/driver-jdbc/src/provider.ts'
import { JDBC_COMPAT_MODES, JDBC_FAMILIES, jdbcPreset, streamingFor, withStreamingProperties } from '../packages/driver-jdbc/src/presets.ts'
import { jdbcPackDigest as coreJdbcPackDigest } from '../packages/data-center/src/host/application/jdbc-drivers.ts'
import { jdbcSettingsViewSchema } from '../packages/data-center/src/shared/schemas/jdbc.ts'
import { writeDriverJar, writeZip } from './helpers/zip-writer.ts'

/**
 * driver-jdbc（Step 2）：最小 ZIP 读取器读 stored / deflate 条目；JAR 只读识别读出
 * ServiceLoader 驱动类与折行的 manifest（标题 / 版本），每个 jar 算 SHA-256，包摘要与核心算法一致；
 * Java 探测按 手动目录 → JAVA_HOME → PATH → 常见目录 的顺序，`java -version` 解析主版本（≥ 11）与厂商；
 * 预设给出五种内置数据库家族（MySQL / PostgreSQL / Oracle / OceanBase MySQL / OceanBase Oracle）与四种兼容模式。
 */
const BANNER_17 = 'openjdk version "17.0.13" 2024-10-15\nOpenJDK Runtime Environment Temurin-17.0.13+11 (build 17.0.13+11)\nOpenJDK 64-Bit Server VM Temurin-17.0.13+11 (build 17.0.13+11, mixed mode)\n'

test('zip reader: stored and deflated entries, UTF-8 names, absent entries and corrupt archives', () => {
  const bytes = writeZip([
    { name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n' },
    { name: 'META-INF/services/java.sql.Driver', data: 'com.example.Driver\n', deflate: true },
    { name: 'META-INF/描述.txt', data: Buffer.from([0x00, 0xff, 0x10, 0x00]), deflate: true },
    { name: 'empty.txt', data: '' },
  ])
  const reader = ZipReader.open(bytes)
  assert.deepEqual(reader.entries().map((entry) => entry.name).sort(), ['META-INF/MANIFEST.MF', 'META-INF/services/java.sql.Driver', 'META-INF/描述.txt', 'empty.txt'])
  assert.equal(reader.readText('META-INF/MANIFEST.MF'), 'Manifest-Version: 1.0\n')
  assert.equal(reader.readText('META-INF/services/java.sql.Driver'), 'com.example.Driver\n')
  assert.deepEqual([...reader.read('META-INF/描述.txt')], [0x00, 0xff, 0x10, 0x00])
  assert.equal(reader.read('empty.txt').length, 0)
  assert.equal(reader.has('nope'), false)
  assert.equal(reader.readText('nope'), undefined)
  assert.throws(() => reader.read('nope'), ZipFormatError)
  assert.throws(() => ZipReader.open(Buffer.from('definitely not a zip file at all')), ZipFormatError)
  // A truncated archive (no end record) is refused, not misparsed.
  assert.throws(() => ZipReader.open(bytes.subarray(0, bytes.length - 10)), ZipFormatError)
  // An archive with a trailing comment still finds its end record.
  const commented = Buffer.concat([bytes, Buffer.from('jar comment')])
  assert.equal(ZipReader.open(commented).readText('empty.txt'), '')
  // Structural offsets are validated before slicing; duplicates are rejected rather than shadowed.
  const brokenOffset = Buffer.from(bytes)
  const eocd = brokenOffset.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  brokenOffset.writeUInt32LE(0xfffffff0, eocd + 16)
  assert.throws(() => ZipReader.open(brokenOffset), ZipFormatError)
  assert.throws(() => ZipReader.open(writeZip([
    { name: 'same.txt', data: 'one' }, { name: 'same.txt', data: 'two' },
  ])), /duplicate entry/)
  // Inflating only the metadata entry is bounded even when an archive claims a decompression bomb.
  const bomb = ZipReader.open(writeZip([
    { name: 'META-INF/MANIFEST.MF', data: Buffer.alloc(16 * 1024 * 1024 + 1, 0x20), deflate: true },
  ]))
  assert.throws(() => bomb.readText('META-INF/MANIFEST.MF'), /too large to inspect/)
})

test('manifest: folded lines, first key wins, sections after the first blank line are ignored', () => {
  const text = 'Manifest-Version: 1.0\r\nImplementation-Title: MySQL Connector/J\r\nImplementation-Version: 8.4.0\r\nLong-Key: a value that is long enough to be fold\r\n ed across lines\r\nImplementation-Version: 9.9.9\r\n\r\nName: META-INF/services/java.sql.Driver\r\nImplementation-Version: 0.0.1\r\n'
  const manifest = parseManifest(text)
  assert.equal(manifest['Manifest-Version'], '1.0')
  assert.equal(manifest['Implementation-Title'], 'MySQL Connector/J')
  assert.equal(manifest['Implementation-Version'], '8.4.0', 'the first occurrence wins')
  assert.equal(manifest['Long-Key'], 'a value that is long enough to be folded across lines')
  assert.equal(manifest['Name'], undefined, 'per-entry sections are not the main section')
  assert.equal(inspectionVersion({ 'Implementation-Version': '23.5.0.24.07' }), '23.5.0.24.07')
  assert.equal(inspectionVersion({ 'Bundle-Version': '42.7.4.SNAPSHOT' }), '42.7.4')
  assert.equal(inspectionVersion({}), 'unknown')
  assert.deepEqual(serviceLoaderClasses('# comment\n\n  com.mysql.cj.jdbc.Driver  \n# another\ncom.mysql.cj.jdbc.Driver\ncom.mysql.jdbc.Driver\n'), ['com.mysql.cj.jdbc.Driver', 'com.mysql.jdbc.Driver'])
  assert.equal(pickDriverClass(['com.mysql.jdbc.Driver', 'other.Driver'], jdbcPreset('mysql')), 'com.mysql.jdbc.Driver')
  assert.equal(pickDriverClass(['other.Driver', 'com.mysql.cj.jdbc.Driver'], jdbcPreset('mysql')), 'com.mysql.cj.jdbc.Driver', 'the preset prefers its first known class')
  assert.equal(pickDriverClass(['x.Driver'], jdbcPreset('generic')), 'x.Driver')
  assert.equal(pickDriverClass([], jdbcPreset('generic')), undefined)
})

test('java detection: version banner, vendor, binary lookup, PATH scan and common directories', async () => {
  assert.deepEqual(parseJavaVersion(BANNER_17), { major: 17, version: '17.0.13' })
  assert.deepEqual(parseJavaVersion('java version "1.8.0_392"\nJava(TM) SE Runtime Environment (build 1.8.0_392-b08)'), { major: 8, version: '1.8.0_392' })
  assert.deepEqual(parseJavaVersion('openjdk version "21.0.2" 2024-01-16 LTS'), { major: 21, version: '21.0.2' })
  assert.equal(parseJavaVersion('no version here'), undefined)
  assert.equal(parseJavaVendor(BANNER_17), 'Temurin')
  assert.equal(parseJavaVendor('OpenJDK 64-Bit Server VM Zulu21.30+15'), 'Zulu')
  assert.equal(parseJavaVendor('OpenJDK 64-Bit Server VM Corretto-17.0.13'), 'Corretto')
  assert.equal(parseJavaVendor('Java HotSpot(TM) 64-Bit Server VM (build 17.0.13+11-LTS-2688)'), 'Oracle')
  assert.equal(parseJavaVendor('OpenJDK 64-Bit Server VM (build 17.0.13+11)'), 'OpenJDK')
  assert.equal(parseJavaVendor('something else'), undefined)
  assert.equal(javaExecutableOf('C:\\jdk-17', 'win32', (path) => path === 'C:\\jdk-17\\bin\\java.exe'), 'C:\\jdk-17\\bin\\java.exe')
  assert.equal(javaExecutableOf('relative/jdk', 'win32', () => true), undefined, 'a relative directory is not a Java home')
  assert.equal(javaExecutableOf('/opt/jdk', 'linux', (path) => path === join('/opt/jdk', 'bin', 'java')), join('/opt/jdk', 'bin', 'java'))

  const files = new Set<string>()
  const exists = (path: string): boolean => files.has(path)
  assert.equal(javaOnPath({ platform: 'win32', env: { PATH: 'C:\\other;C:\\jdk-17\\bin' }, exists }), undefined)
  files.add('C:\\jdk-17\\bin\\java.exe')
  assert.equal(javaOnPath({ platform: 'win32', env: { Path: 'C:\\other;C:\\jdk-17\\bin' }, exists }), 'C:\\jdk-17\\bin\\java.exe')
  const linuxJava = join('/opt/jdk/bin', 'java')
  assert.equal(javaOnPath({ platform: 'linux', env: { PATH: ['/usr/bin', '/opt/jdk/bin'].join(delimiter) }, exists: (path) => path === linuxJava }), linuxJava)

  const dirs: Record<string, string[]> = {
    'C:\\Program Files\\Java': ['jdk1.8.0_392', 'jdk-17.0.13.11-hotspot', 'jre1.8.0_392'],
    'C:\\Program Files\\Eclipse Adoptium': ['jdk-21.0.3.9-hotspot'],
    'C:\\Program Files\\Microsoft': ['jdk-11.0.23-windows-x64'],
  }
  const homes = commonJavaHomes({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, listDirectories: (path) => dirs[path] ?? [] })
  assert.deepEqual(homes, [
    'C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.3.9-hotspot', 'C:\\Program Files\\Java\\jdk-17.0.13.11-hotspot', 'C:\\Program Files\\Microsoft\\jdk-11.0.23-windows-x64', 'C:\\Program Files\\Java\\jdk1.8.0_392',
  ])
  // Roots are literals; the homes under them are joined with the host's rules, so the expectations are built the same way.
  const macRoot = '/Library/Java/JavaVirtualMachines'
  assert.deepEqual(commonJavaHomes({ platform: 'darwin', listDirectories: (path) => path === macRoot ? ['temurin-17.jdk', 'zulu-21.jdk'] : [] }),
    [join(macRoot, 'zulu-21.jdk', 'Contents', 'Home'), join(macRoot, 'temurin-17.jdk', 'Contents', 'Home')])
  const linuxRoot = '/usr/lib/jvm'
  assert.deepEqual(commonJavaHomes({ platform: 'linux', listDirectories: (path) => path === linuxRoot ? ['java-17-openjdk-amd64', 'java-21-openjdk-amd64'] : [] }),
    [join(linuxRoot, 'java-21-openjdk-amd64'), join(linuxRoot, 'java-17-openjdk-amd64')])

  // The probe itself: an injected runner answers `java -version`; directories are injected through `exists`.
  const runs: string[] = []
  const run = async (command: string, args: readonly string[]) => {
    runs.push(`${command} ${args.join(' ')}`)
    if (command.endsWith('jdk8\\bin\\java.exe')) return { stdout: '', stderr: 'java version "1.8.0_392"' }
    if (command.endsWith('broken\\bin\\java.exe')) throw new Error('spawn failed')
    return { stdout: BANNER_17, stderr: '' }
  }
  const base = { platform: 'win32' as const, env: {}, exists, run }
  assert.deepEqual(await detectJava({ mode: 'manual', javaHome: 'C:\\jdk-17', maxHeapMb: 512, idleMinutes: 5 }, { ...base, exists: () => true }),
    { source: 'setting', javaHome: 'C:\\jdk-17', version: '17.0.13', vendor: 'Temurin', ok: true })
  assert.deepEqual(await detectJava({ mode: 'manual', javaHome: '  ', maxHeapMb: 512, idleMinutes: 5 }, base), { source: 'none', ok: false, problem: 'not-found' })
  assert.deepEqual(await detectJava({ mode: 'manual', javaHome: 'C:\\missing', maxHeapMb: 512, idleMinutes: 5 }, base), { source: 'setting', javaHome: 'C:\\missing', ok: false, problem: 'no-java-binary' })
  assert.deepEqual(await detectJava({ mode: 'manual', javaHome: 'C:\\jdk8', maxHeapMb: 512, idleMinutes: 5 }, { ...base, exists: () => true }), { source: 'none', javaHome: 'C:\\jdk8', version: '1.8.0_392', ok: false, problem: 'too-old' })
  assert.deepEqual(await detectJava({ mode: 'manual', javaHome: 'C:\\broken', maxHeapMb: 512, idleMinutes: 5 }, { ...base, exists: () => true }), { source: 'setting', javaHome: 'C:\\broken', ok: false, problem: 'no-java-binary' })
  // auto: JAVA_HOME wins, else PATH, else common directories, else nothing.
  const auto = { mode: 'auto' as const, maxHeapMb: 512, idleMinutes: 5 }
  assert.equal((await detectJava(auto, { ...base, env: { JAVA_HOME: 'C:\\jdk-17' }, exists: () => true })).source, 'JAVA_HOME')
  files.add('D:\\jdk-21\\bin\\java.exe')
  const viaPath = await detectJava(auto, { ...base, env: { PATH: 'D:\\jdk-21\\bin' } })
  assert.equal(viaPath.source, 'PATH')
  assert.equal(viaPath.javaHome, 'D:\\jdk-21')
  const viaCommon = await detectJava(auto, { ...base, env: { ProgramFiles: 'C:\\Program Files' }, exists: (path) => path.endsWith('jdk-17.0.13.11-hotspot\\bin\\java.exe'), listDirectories: (path) => dirs[path] ?? [] })
  assert.equal(viaCommon.source, 'common-dir')
  assert.equal(viaCommon.javaHome, 'C:\\Program Files\\Java\\jdk-17.0.13.11-hotspot')
  assert.deepEqual(await detectJava(auto, base), { source: 'none', ok: false, problem: 'not-found' })
  assert.ok(runs.every((line) => line.endsWith('-version')), 'only `java -version` is ever run')
})

test('jar inspection: digests, driver classes, folded manifest title and version; the preset picks the class', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dc-jdbc-'))
  try {
    const driver = writeDriverJar({ classes: ['com.mysql.jdbc.Driver', 'com.mysql.cj.jdbc.Driver'], title: 'MySQL Connector/J', version: '8.4.0' })
    const companion = writeZip([{ name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\nImplementation-Version: 1.0.0\n' }, { name: 'com/mysql/xstreams.class', data: 'x' }])
    const connector = join(dir, 'mysql-connector-j-8.4.0.jar')
    const extra = join(dir, 'xstreams.jar')
    writeFileSync(connector, driver)
    writeFileSync(extra, companion)
    writeFileSync(join(dir, 'not-a-jar.jar'), 'plain text')
    const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

    const inspection = await inspectJars([connector, extra], 'mysql')
    assert.deepEqual(inspection.jars.map((jar) => [jar.name, jar.digest, jar.size]), [['mysql-connector-j-8.4.0.jar', sha(driver), driver.length], ['xstreams.jar', sha(companion), companion.length]])
    assert.deepEqual(inspection.candidate, { driverClass: 'com.mysql.cj.jdbc.Driver', driverVersion: '8.4.0', title: 'MySQL Connector/J', classes: ['com.mysql.jdbc.Driver', 'com.mysql.cj.jdbc.Driver'] })
    assert.equal(inspection.digest, jdbcPackDigest(inspection.jars))
    assert.equal(inspection.digest, coreJdbcPackDigest(inspection.jars), 'the bundle and the core compute the same pack digest')
    assert.equal((await inspectJars([extra, connector], 'mysql')).digest, inspection.digest, 'the order of the JARs does not matter')
    assert.equal((await inspectJars([connector], 'generic')).candidate.driverClass, 'com.mysql.jdbc.Driver', 'generic keeps the first declared class')
    assert.equal((await inspectJars([connector], 'postgresql')).candidate.driverClass, 'com.mysql.jdbc.Driver', 'an unexpected class still names a driver')

    await assert.rejects(() => inspectJars([join(dir, 'not-a-jar.jar')], 'mysql'), /not a readable JAR/)
    await assert.rejects(() => inspectJars([extra], 'mysql'), /No META-INF\/services\/java.sql.Driver/)
    await assert.rejects(() => inspectJars([join(dir, 'missing.jar')], 'mysql'), /does not exist/)
    await assert.rejects(() => inspectJars(['relative.jar'], 'mysql'), /must be absolute/)
    await assert.rejects(() => inspectJars([connector], 'nope'), /Unknown JDBC preset/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the provider exposes the presets and wires inspection, detection and contributions', async () => {
  const provider = createJdbcProvider({
    java: { platform: 'linux', env: {}, exists: () => false, run: async () => ({ stdout: '', stderr: '' }) },
  })
  assert.deepEqual(provider.families.map((family) => family.id), ['mysql', 'postgres', 'oracle', 'oceanbase-mysql', 'oceanbase-oracle'], 'family ids match the native product ids')
  assert.ok(provider.families.every((family) => family.builtIn && family.badge !== undefined && family.driverClasses.length > 0))
  assert.deepEqual(provider.compatModes.map((mode) => mode.id), ['generic', 'mysql', 'postgresql', 'oracle'])
  assert.equal(provider.compatModes[0]?.urlTemplate, '')
  assert.equal((provider.compatModes[2]?.label as { zh: string }).zh, 'PostgreSQL 兼容')
  assert.equal((provider.compatModes[2]?.hint as { en: string }).en.includes('Kingbase'), true)
  const view = {
    providerInstalled: true, families: provider.families, compatModes: provider.compatModes, drivers: [],
    java: { source: 'none', ok: false, problem: 'not-found' },
    javaSettings: { mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }, jvms: [],
  }
  const checked = jdbcSettingsViewSchema.safeParse(view)
  assert.equal(checked.success, true, checked.success ? '' : JSON.stringify(checked.error.issues))
  assert.deepEqual(checked.data?.compatModes, provider.compatModes, 'compatibility modes have no family-only presetId')
  assert.equal(JDBC_FAMILIES[0]?.propertyDefaults.useCursorFetch, 'true')
  assert.equal(JDBC_FAMILIES.find((family) => family.id === 'mysql')?.propertyDefaults.sslMode, 'DISABLED')
  assert.equal(JDBC_FAMILIES.find((family) => family.id === 'postgres')?.propertyDefaults.sslmode, 'disable')
  assert.equal(JDBC_COMPAT_MODES.find((mode) => mode.id === 'mysql')?.propertyDefaults.sslMode, 'DISABLED')
  assert.equal(JDBC_COMPAT_MODES.find((mode) => mode.id === 'postgresql')?.propertyDefaults.sslmode, 'disable')
  assert.equal(JDBC_COMPAT_MODES[3]?.defaultPort, 1521)
  assert.equal(JDBC_FAMILIES.find((family) => family.id === 'oceanbase-mysql')?.defaultPort, 2881)
  assert.equal(JDBC_FAMILIES.find((family) => family.id === 'oceanbase-oracle')?.driverClasses[0], 'com.oceanbase.jdbc.Driver')
  assert.equal(JDBC_FAMILIES.find((family) => family.id === 'oceanbase-oracle')?.propertyDefaults.useCursorFetch, 'true')
  assert.equal(JDBC_FAMILIES.find((family) => family.id === 'oceanbase-mysql')?.propertyDefaults.useSSL, 'false')
  assert.equal(JDBC_FAMILIES.find((family) => family.id === 'oceanbase-oracle')?.propertyDefaults.useSSL, 'false')
  assert.deepEqual(await provider.javaRuntime({ mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }), { source: 'none', ok: false, problem: 'not-found' })
  await assert.rejects(() => provider.inspectJars(['C:\\a.jar'], 'unknown-preset'), /preset/i)
  // The Java-bound halves (test load, JVMs, sessions) are covered with the fake bridge in test/jdbc-jvm.test.ts and test/jdbc-session.test.ts.
  const base = {
    id: 'jdbc-postgresql-42-7-4', driverVersion: '42.7.4', driverTitle: 'pgjdbc', driverClass: 'org.postgresql.Driver',
    jars: [{ path: 'C:\\drivers\\postgresql-42.7.4.jar', digest: 'a'.repeat(64), size: 1, name: 'postgresql-42.7.4.jar' }],
    urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}', properties: {}, jvmOptions: [], enabled: true, createdAt: 0,
  }
  const contribution = provider.createContribution({ ...base, familyId: 'postgresql', presetId: 'postgresql' }, { javaSettings: () => ({ mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }) })
  assert.equal(contribution.manifest.id, base.id)
  assert.deepEqual(contribution.manifest.products.map((product) => product.id), ['postgresql'])
  assert.equal(typeof contribution.load, 'function')
  assert.throws(() => provider.createContribution({ ...base, familyId: 'x', presetId: 'nope' }, { javaSettings: () => ({ mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }) }), /Unknown JDBC preset/)
  await provider.shutdown?.()
  assert.deepEqual(provider.jvms(), [])
})

test('streaming strategy: generic connections use a known driver cursor and Connector/J gets its cursor properties by default', () => {
  const generic = jdbcPreset('generic')
  assert.equal(streamingFor(generic, 'com.mysql.cj.jdbc.Driver'), 'mysql-cursor')
  assert.equal(streamingFor(generic, 'com.mysql.jdbc.Driver'), 'mysql-cursor')
  assert.equal(streamingFor(generic, 'com.oceanbase.jdbc.Driver'), 'mysql-cursor')
  assert.equal(streamingFor(generic, 'org.postgresql.Driver'), 'postgres-tx-cursor')
  assert.equal(streamingFor(generic, 'dm.jdbc.driver.DmDriver'), 'plain', 'an unknown driver keeps the plain setFetchSize strategy')
  assert.equal(streamingFor(jdbcPreset('mysql'), 'com.mysql.cj.jdbc.Driver'), 'mysql-cursor')
  assert.equal(streamingFor(jdbcPreset('postgresql'), 'org.postgresql.Driver'), 'postgres-tx-cursor')
  assert.equal(streamingFor(jdbcPreset('oracle'), 'oracle.jdbc.OracleDriver'), 'plain')
  assert.equal(streamingFor(jdbcPreset('oceanbase-mysql'), 'com.oceanbase.jdbc.Driver'), 'mysql-cursor')
  assert.equal(streamingFor(jdbcPreset('oceanbase-oracle'), 'com.oceanbase.jdbc.Driver'), 'mysql-cursor')

  assert.deepEqual(withStreamingProperties('mysql-cursor', {}), { useCursorFetch: 'true', useServerPrepStmts: 'true' })
  assert.deepEqual(
    withStreamingProperties('mysql-cursor', { useCursorFetch: 'false' }),
    { useCursorFetch: 'false' },
    'an explicit opt-out is not overwritten with the other cursor switch',
  )
  assert.deepEqual(
    withStreamingProperties('mysql-cursor', {}, 'jdbc:mysql://db/app?useCursorFetch=false'),
    {},
    'a URL opt-out is respected as a whole',
  )
  assert.deepEqual(withStreamingProperties('postgres-tx-cursor', {}), {}, 'pgjdbc needs no connection-level properties')
  assert.deepEqual(withStreamingProperties('plain', { a: 'b' }), { a: 'b' })
})
