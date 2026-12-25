import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DriverManifest } from '@dsh-data-center/driver-sdk/runtime'
import { inspectExternalDriverPack } from '../packages/data-center/src/host/application/connections.ts'
import { createFakeDriver } from './helpers/fake-driver.ts'
import { createTestKernel } from './helpers/kernel.ts'

const FAKE_DRIVER_URL = pathToFileURL(join(import.meta.dirname, 'helpers', 'fake-driver.ts')).href
const OWNER = { kind: 'user', id: 'owner' } as const

function staticManifest(id: string, version = '1.0.0'): DriverManifest {
  const base = createFakeDriver('ext-db').contribution.manifest
  return { ...base, id, version, label: { zh: '静态外置驱动', en: 'Static external driver' } } as unknown as DriverManifest
}

function writeStaticPack(directory: string, id: string, version = '1.0.0'): DriverManifest {
  mkdirSync(directory, { recursive: true })
  const manifest = staticManifest(id, version)
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name: `test-${id}`, version, type: 'module',
    dshDataCenter: { manifest: 'manifest.json', entry: './index.js' },
  }))
  writeFileSync(join(directory, 'index.js'), [
    `import { createFakeDriver } from ${JSON.stringify(FAKE_DRIVER_URL)}`,
    "const base = createFakeDriver('ext-db')",
    `export const contribution = { ...base.contribution, manifest: ${JSON.stringify(manifest)} }`,
  ].join('\n') + '\n')
  return manifest
}

test('external pack inspection reads a pure JSON manifest without executing the entry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dc-static-invalid-'))
  const directory = join(root, 'invalid-pack')
  const marker = join(directory, 'executed.flag')
  const manifest = staticManifest('external-invalid')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ ...manifest, apiVersion: 2 }))
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name: 'external-invalid', version: '1.0.0', type: 'module',
    dshDataCenter: { manifest: 'manifest.json', entry: './index.js' },
  }))
  writeFileSync(join(directory, 'index.js'), [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(marker)}, 'module executed')`,
    `export const contribution = { manifest: ${JSON.stringify({ ...manifest, apiVersion: 2 })}, load() { throw new Error('not used') } }`,
  ].join('\n'))
  const env = await createTestKernel()
  try {
    const inspection = await inspectExternalDriverPack(directory)
    assert.equal(inspection.root, directory)
    assert.equal(inspection.entryRelative, 'index.js')
    assert.equal(inspection.manifest.id, 'external-invalid')
    assert.match(inspection.contentDigest, /^[0-9a-f]{64}$/)
    assert.equal(existsSync(marker), false, 'inspection never imports the entry module')
    await assert.rejects(() => env.kernel.connectionService.inspectExternalDriver(directory, OWNER), (error: { code?: string }) => error.code === 'database/driver-api-incompatible')
    assert.equal(existsSync(marker), false, 'an invalid static manifest fails before any module code executes')
    assert.equal(env.catalog.list().packs.some((pack) => pack.id === 'external-invalid'), false)
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a content-addressed external pack reload after unload imports the repaired bytes, not the cached module', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dc-static-reload-'))
  const directory = join(root, 'reload-pack')
  writeStaticPack(directory, 'external-reload', '1.0.0')
  const env = await createTestKernel()
  try {
    const first = await inspectExternalDriverPack(directory)
    const firstCandidate = await env.kernel.connectionService.inspectExternalDriver(directory, OWNER)
    const firstView = await env.kernel.connectionService.loadExternalDriver({ path: firstCandidate.path, ticket: firstCandidate.ticket }, OWNER)
    assert.equal(firstView.packs.find((pack) => pack.id === 'external-reload')?.version, '1.0.0')
    assert.deepEqual(firstView.packs.find((pack) => pack.id === 'external-reload')?.source, { kind: 'node-pack', path: directory, digest: first.contentDigest })
    assert.equal(env.kernel.connectionService.externalDriverDigest('external-reload'), first.contentDigest)
    const snapshotDirectory = join(tmpdir(), 'dsh-data-center-driver-packs', first.contentDigest)
    assert.equal(existsSync(snapshotDirectory), true)

    await env.kernel.connectionService.unloadExternalDriver('external-reload')
    assert.equal(env.kernel.connectionService.externalDriverDigest('external-reload'), undefined)
    assert.equal(existsSync(snapshotDirectory), false, 'unloading removes the content-addressed snapshot instead of leaving an orphan')
    writeStaticPack(directory, 'external-reload', '2.0.0')
    const second = await inspectExternalDriverPack(directory)
    assert.notEqual(second.contentDigest, first.contentDigest, 'rewritten pack content gets a new digest')
    const secondCandidate = await env.kernel.connectionService.inspectExternalDriver(directory, OWNER)
    const secondView = await env.kernel.connectionService.loadExternalDriver({ path: secondCandidate.path, ticket: secondCandidate.ticket }, OWNER)
    assert.equal(secondView.packs.find((pack) => pack.id === 'external-reload')?.version, '2.0.0',
      'the new snapshot URL bypasses Node ESM caching instead of returning the old manifest')
    assert.equal(env.kernel.connectionService.externalDriverDigest('external-reload'), second.contentDigest)
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the runtime contribution manifest must match the prevalidated static JSON manifest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dc-static-mismatch-'))
  const directory = join(root, 'mismatch-pack')
  const manifest = writeStaticPack(directory, 'external-mismatch', '1.0.0')
  writeFileSync(join(directory, 'index.js'), [
    `export const contribution = { manifest: ${JSON.stringify({ ...manifest, version: '9.9.9' })}, load() { throw new Error('not reached') } }`,
  ].join('\n'))
  const env = await createTestKernel()
  try {
    const candidate = await env.kernel.connectionService.inspectExternalDriver(directory, OWNER)
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver({ path: candidate.path, ticket: candidate.ticket }, OWNER), (error: { code?: string }) => error.code === 'database/driver-manifest-invalid')
    assert.equal(env.catalog.list().packs.some((pack) => pack.id === 'external-mismatch'), false)
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('inspection tickets are one-time, path and digest bound, and expire before import', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dc-ticket-'))
  const directory = join(root, 'ticket-pack')
  writeStaticPack(directory, 'external-ticket', '1.0.0')
  const env = await createTestKernel()
  try {
    const clock = env.kernel.environment.clock as { now(): number }
    const realNow = clock.now.bind(clock)
    let now = realNow()
    clock.now = () => now
    try {
      await assert.rejects(
        () => env.kernel.connectionService.loadExternalDriver({ path: directory, ticket: 'not-a-real-ticket' }, OWNER),
        (error: { code?: string }) => error.code === 'database/approval-required',
      )
      const wrongPath = await env.kernel.connectionService.inspectExternalDriver(directory, OWNER)
      await assert.rejects(
        () => env.kernel.connectionService.loadExternalDriver({ path: join(root, 'another-pack'), ticket: wrongPath.ticket }, OWNER),
        (error: { code?: string }) => error.code === 'database/approval-stale',
        'a ticket cannot be redirected to another path',
      )
      await assert.rejects(
        () => env.kernel.connectionService.loadExternalDriver({ path: wrongPath.path, ticket: wrongPath.ticket }, OWNER),
        (error: { code?: string }) => error.code === 'database/approval-required',
        'even a mismatched load consumes the ticket',
      )

      const bound = await env.kernel.connectionService.inspectExternalDriver(directory, OWNER)
      await assert.rejects(
        () => env.kernel.connectionService.loadExternalDriver({ path: bound.path, ticket: bound.ticket }, { kind: 'user', id: 'someone-else' }),
        (error: { code?: string }) => error.code === 'database/permission-denied',
        'a ticket issued to one owner cannot be redeemed by another',
      )
      await assert.rejects(() => env.kernel.connectionService.loadExternalDriver({ path: bound.path, ticket: bound.ticket }, OWNER),
        (error: { code?: string }) => error.code === 'database/approval-required', 'a rejected owner still consumes the one-time ticket')

      const changed = await env.kernel.connectionService.inspectExternalDriver(directory, OWNER)
      writeFileSync(join(directory, 'index.js'), `${readFileSync(join(directory, 'index.js'), 'utf8')}\n// changed after inspection\n`)
      await assert.rejects(
        () => env.kernel.connectionService.loadExternalDriver({ path: changed.path, ticket: changed.ticket }, OWNER),
        (error: { code?: string; details?: { expectedContentDigest?: string; contentDigest?: string } }) =>
          error.code === 'database/approval-stale' && error.details?.expectedContentDigest === changed.contentDigest && error.details?.contentDigest !== changed.contentDigest,
        'content changed after inspection is refused before import',
      )
      assert.equal(env.catalog.list().packs.some((pack) => pack.id === 'external-ticket'), false)

      const expiring = await env.kernel.connectionService.inspectExternalDriver(directory, OWNER)
      assert.equal(expiring.expiresAt, now + 60_000)
      now += 60_001
      await assert.rejects(
        () => env.kernel.connectionService.loadExternalDriver({ path: expiring.path, ticket: expiring.ticket }, OWNER),
        (error: { code?: string }) => error.code === 'database/approval-stale',
        'an expired ticket is refused',
      )
    } finally {
      clock.now = realNow
    }
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})
