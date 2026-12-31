import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DriverCatalog } from '../packages/data-center/src/host/catalog.ts'
import { createFeatureRegistry } from '../packages/data-center/src/host/features/index.ts'
import { DEFAULT_RUNTIME_CONFIG, type Config } from '../packages/data-center/src/host/config.ts'
import { RuntimeKernel } from '../packages/data-center/src/host/kernel.ts'
import { MemoryCredentialStore } from '../packages/data-center/src/host/storage/credentials.ts'
import { contribution as sqliteContribution } from '../packages/driver-sqlite/src/manifest.ts'
import { MemoryStorageDomain } from './helpers/memory-storage.ts'

test('real SQLite: result binding resolves, then one atomic edit updates, inserts and deletes exactly the loaded rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dc-result-edit-sqlite-'))
  const database = join(dir, 'edit.db')
  writeFileSync(database, Buffer.alloc(0))
  const storage = new MemoryStorageDomain()
  const credentials = new MemoryCredentialStore()
  const catalog = new DriverCatalog(createFeatureRegistry())
  await catalog.register(sqliteContribution)
  const runtime = { ...DEFAULT_RUNTIME_CONFIG }
  const config = { runtime: { get: () => runtime } } as unknown as Config
  const ctx = {
    storageDomain: storage,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get(name: string) {
      if (name === 'credentials') return credentials
      if (name === 'dshHomePath') return (...parts: string[]) => join(dir, ...parts)
      return undefined
    },
    on() { return () => undefined },
  }
  const kernel = await RuntimeKernel.open(ctx as never, config, catalog)
  const actor = { kind: 'user' as const, id: 'result-edit-test' }
  try {
    const saved = await kernel.connectionService.save({
      name: '结果编辑 SQLite', driverId: 'sqlite', productId: 'sqlite', options: { path: database }, readOnly: false,
    })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const execute = async (sql: string) => {
      const started = await kernel.query.startRun({ target, sql }, actor)
      const terminal = await kernel.queryRuntime.waitForTerminal(started.runId, actor)
      assert.equal(terminal.state, 'completed', `${sql}: ${terminal.terminal?.error?.message ?? ''}`)
      return terminal
    }
    await execute('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT DEFAULT \'def\')')
    await execute("INSERT INTO items (name) VALUES ('old-a')")
    await execute("INSERT INTO items (name) VALUES ('old-b')")

    const sql = 'SELECT id, name FROM items ORDER BY id'
    const selected = await execute(sql)
    const resultId = selected.resultIds[0]!
    const page = await kernel.query.page({ resultId, offset: 0, limit: 100 }, actor)
    assert.deepEqual(page.rows, [
      [{ kind: 'int64', value: '1' }, { kind: 'text', value: 'old-a' }],
      [{ kind: 'int64', value: '2' }, { kind: 'text', value: 'old-b' }],
    ])
    await kernel.query.releaseResult({ resultId }, actor)

    const binding = await kernel.edit.resolveResult({ target, sql, columns: page.result.columns.map((column) => column.name) })
    assert.equal(binding.supported, true)
    if (!binding.supported) return
    assert.equal(binding.requiresIdentityConfirmation, false)
    assert.deepEqual(binding.columns.map((column) => column.columnName), ['id', 'name'])

    const preview = await kernel.edit.previewBatch({
      target, object: binding.object,
      operations: [
        {
          kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'new-a' } },
          expected: { id: { kind: 'int64', value: '1' }, name: { kind: 'text', value: 'old-a' } },
        },
        {
          kind: 'delete', key: { id: { kind: 'int64', value: '2' } },
          expected: { id: { kind: 'int64', value: '2' }, name: { kind: 'text', value: 'old-b' } },
        },
        { kind: 'insert', values: { name: { kind: 'text', value: 'new-row' } } },
      ],
    })
    const applied = await kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest })
    assert.deepEqual(applied, { applied: true, affectedRows: 3, replayed: false })

    const after = await execute('SELECT id, name, note FROM items ORDER BY id')
    const rows = (await kernel.query.page({ resultId: after.resultIds[0]!, offset: 0, limit: 100 }, actor)).rows
    assert.deepEqual(rows, [
      [{ kind: 'int64', value: '1' }, { kind: 'text', value: 'new-a' }, { kind: 'text', value: 'def' }],
      [{ kind: 'int64', value: '2' }, { kind: 'text', value: 'new-row' }, { kind: 'text', value: 'def' }],
    ])
  } finally {
    await kernel.shutdown().catch(() => undefined)
    await catalog.shutdown().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})
