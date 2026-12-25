/**
 * Published-tarball contract: an empty directory with no access to this repository's sources
 * installs the packed SDK, typechecks against its published declarations, registers a minimal
 * DriverPack through the documented surface and runs a real probe/execute round trip.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')
const windows = process.platform === 'win32'
const npm = windows ? 'npm.cmd' : 'npm'

function run(command: string, args: readonly string[], cwd: string): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: windows && command === npm,
    env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' },
  })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${String(result.status)})\n${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  }
  return result.stdout ?? ''
}

const CONSUMER_SOURCE = `
import { driverId, productId, type ColumnMetadata, type DriverManifest, type ProductManifest, type TransactionStatus } from '@dsh-data-center/driver-sdk/wire'
import {
  validateManifest, type ConnectRequest, type DialectRuntime, type DriverContribution, type DriverError, type DriverSession,
  type DriverSessionFacets, type ExecuteRequest, type ProbeResult, type ProductRuntime, type StatementOutcome, type TransactionFacet, type ValueCodec,
} from '@dsh-data-center/driver-sdk/runtime'
import { splitSqlBoundaries } from '@dsh-data-center/driver-sdk/sql'

const authoring: ProductManifest['authoring'] = {
  version: 2, editorLanguageId: 'plain', identifierQuote: '"', stringQuote: "'", extraStringQuotes: [], stringEscape: 'standard', escapeStringPrefixes: [],
  lineComments: ['--'], lineCommentRequiresWhitespace: false, blockComments: [{ start: '/*', end: '*/', nested: false }], executableComments: [],
  supportsDollarQuote: false, batchTerminator: '', blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF'],
  statementCategories: { SELECT: 'read' }, lockingReadPatterns: [], writingReadPatterns: [], implicitCommitKeywords: [], keywords: ['SELECT'],
  literals: { booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text', timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'unit-text', jsonLiteral: 'text' },
}
const product: ProductManifest = {
  id: productId('sdk-fixture'), label: 'SDK Fixture', namespaces: [], fields: [], secretSlots: [], authoring,
  features: {
    'query.execute': { available: true }, 'query.cancel': { available: true },
    'transaction.managed': { available: true, limits: { isolations: ['read-committed'], savepoints: false, readOnlyBegin: false } },
  },
}
export const manifest: DriverManifest = {
  apiVersion: 3, id: driverId('sdk-fixture'), version: '1.0.0', label: 'SDK Fixture', products: [product],
}
const column: ColumnMetadata = {
  name: 'n', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false,
}
const dialect: DialectRuntime = {
  quoteIdentifier: (name) => '"' + name.replaceAll('"', '""') + '"',
  qualify: (ref) => [...ref.namespace, ref.name].join('.'),
  placeholder: (index) => '$' + String(index + 1),
  literal: (value) => (value.kind === 'text' ? "'" + value.value.replaceAll("'", "''") + "'" : value.kind === 'null' ? 'NULL' : undefined),
}
class FixtureSession implements DriverSession {
  readonly dialect = dialect
  readonly authoring = product.authoring
  readonly facets: DriverSessionFacets
  #open = false
  #ended: 'committed' | 'rolled-back' | undefined
  constructor() {
    const transaction: TransactionFacet = {
      begin: async () => { this.#open = true; this.#ended = undefined },
      commit: async () => { this.#open = false; this.#ended = 'committed'; return { commandTag: 'COMMIT' } },
      rollback: async () => { this.#open = false; this.#ended = 'rolled-back' },
      status: async (): Promise<TransactionStatus> => this.#open
        ? { state: 'open', aborted: false }
        : this.#ended === undefined ? { state: 'none' } : { state: 'ended', disposition: this.#ended },
    }
    this.facets = { transaction }
  }
  async probe(_signal: AbortSignal): Promise<ProbeResult> {
    return {
      serverVersion: '1.0.0',
      features: {
        'query.execute': { state: 'supported' }, 'query.cancel': { state: 'supported' },
        'transaction.managed': { state: 'supported', limits: { isolations: ['read-committed'], savepoints: false, readOnlyBegin: false } },
      },
      facts: { readOnlyEnforcement: 'policy-only', stringEscapes: 'standard' },
    }
  }
  async execute(_request: ExecuteRequest): Promise<StatementOutcome> {
    return { results: [{ kind: 'rows', columns: [column], rows: [[{ kind: 'int64', value: '1' }]], hasMore: false, commandTag: 'SELECT 1', warnings: [] }] }
  }
  async cancel(): Promise<void> { /* nothing to stop */ }
  async close(): Promise<void> { /* nothing to close */ }
}
const valueCodec: ValueCodec = {
  decode: () => ({ kind: 'null' }),
  encode: (value) => (value.kind === 'text' ? value.value : null),
}
const runtime: ProductRuntime = {
  validateConnection: async () => [],
  connect: async (_request: ConnectRequest): Promise<DriverSession> => new FixtureSession(),
  valueCodec,
  classifyError: (error: unknown): DriverError => ({ kind: 'unknown', message: error instanceof Error ? error.message : String(error), retryable: false }),
}
export const contribution: DriverContribution = { manifest, load: async () => runtime }
export function statementCount(sql: string): number { return splitSqlBoundaries(sql, authoring).length }
export async function register(registrar: { register(input: DriverContribution): Promise<() => Promise<void>> }): Promise<() => Promise<void>> {
  const issues = validateManifest(manifest, new Set(Object.keys(product.features)))
  if (issues.length > 0) throw new Error(issues.map((issue) => issue.path + ': ' + issue.message).join('; '))
  return await registrar.register(contribution)
}
`

const RUNNER_SOURCE = `
import { register, contribution, manifest, statementCount } from './out/consumer.js'
import { runContractSuite } from '@dsh-data-center/driver-sdk/contract'

const registered = []
const unregister = await register({ async register(input) { registered.push(input); return async () => {} } })
const report = await runContractSuite(contribution, {
  connect: async (product) => {
    const runtime = await contribution.load(product.id)
    return await runtime.connect({
      connectionId: 'sdk-fixture', revision: 1, driverId: manifest.id, productId: product.id, options: {}, secrets: {},
      namespace: [], access: 'read-write', timeouts: { connectMs: 1000, statementMs: 1000 }, signal: new AbortController().signal,
    })
  },
})
console.log(JSON.stringify({
  registered: registered.length,
  apiVersion: manifest.apiVersion,
  statements: statementCount('SELECT 1; SELECT 2'),
  products: report.map((product) => product.productId),
  features: report.flatMap((product) => product.features.map((feature) => feature.id + ':' + feature.facet + ':' + feature.exercised)),
}))
await unregister()
`

test('packed SDK: empty-directory install registers a DriverPack, typechecks and runs', { timeout: 120_000 }, () => {
  assert.ok(existsSync(join(root, 'packages/driver-sdk/lib/wire.d.ts')), 'run npm run build before testing the packed SDK')
  const workspace = mkdtempSync(join(tmpdir(), 'dc-sdk-package-'))
  try {
    run(npm, ['pack', '--pack-destination', workspace, '--silent'], join(root, 'packages/driver-sdk'))
    const tarball = readdirSync(workspace).find((name) => name.endsWith('.tgz'))
    assert.ok(tarball !== undefined, 'npm pack produced no tarball')
    const consumer = join(workspace, 'consumer')
    mkdirSync(consumer)
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'sdk-consumer', private: true, type: 'module' }))
    run(npm, ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline', join(workspace, tarball)], consumer)

    // Published tree only: built JS, declarations and maps; repository sources are never shipped.
    const lib = join(consumer, 'node_modules', '@dsh-data-center', 'driver-sdk', 'lib')
    const files = readdirSync(lib)
    for (const name of ['wire.js', 'wire.js.map', 'wire.d.ts', 'runtime.js', 'runtime.d.ts', 'contract.js', 'contract.d.ts', 'sql-boundaries.js', 'sql-boundaries.d.ts']) {
      assert.ok(files.includes(name), `published lib is missing ${name}`)
    }
    assert.equal(existsSync(join(consumer, 'node_modules', '@dsh-data-center', 'driver-sdk', 'src')), false, 'published tarball must not carry repository sources')

    // The integration guide and its compiling example ship with the package: a consumer adds a database
    // without this repository. The guide must keep naming the contract kit it documents.
    const published = join(consumer, 'node_modules', '@dsh-data-center', 'driver-sdk')
    assert.ok(existsSync(join(published, 'docs', 'DRIVER-PACK-GUIDE.md')), 'published tarball is missing docs/DRIVER-PACK-GUIDE.md')
    assert.match(readFileSync(join(published, 'docs', 'DRIVER-PACK-GUIDE.md'), 'utf8'), /runContractSuite/)
    assert.ok(existsSync(join(published, 'examples', 'minimal-driver.ts')), 'published tarball is missing examples/minimal-driver.ts')

    writeFileSync(join(consumer, 'consumer.ts'), CONSUMER_SOURCE)
    writeFileSync(join(consumer, 'run.mjs'), RUNNER_SOURCE)
    run(process.execPath, [
      join(root, 'node_modules', 'typescript', 'bin', 'tsc'), 'consumer.ts',
      '--strict', '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext',
      '--lib', 'ES2022,DOM', '--skipLibCheck', '--outDir', 'out',
    ], consumer)
    const output = run(process.execPath, ['run.mjs'], consumer).trim().split('\n').at(-1) ?? ''
    const summary = JSON.parse(output) as { registered: number; apiVersion: number; statements: number; products: string[]; features: string[] }
    assert.equal(summary.registered, 1)
    assert.equal(summary.apiVersion, 3)
    assert.equal(summary.statements, 2, 'the published SQL scanner runs from the installed tarball')
    assert.deepEqual(summary.products, ['sdk-fixture'])
    assert.deepEqual(summary.features, ['query.execute:present:true', 'query.cancel:present:false', 'transaction.managed:present:true'])
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})
