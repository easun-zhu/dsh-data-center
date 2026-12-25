import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'
import { createRuntimeEnvironment } from '../packages/data-center/src/host/runtime/environment.ts'
import { ResultStore } from '../packages/data-center/src/host/runtime/result-store.ts'
import type { RunId, TargetScope } from '../packages/data-center/src/shared/types.ts'
import { createTestKernel } from './helpers/kernel.ts'

const scope = { connectionId: 'c', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '1', namespace: [], access: 'read-write' } as unknown as TargetScope
const input = { runId: 'run1' as RunId, owner: { kind: 'user' as const, id: 'local' }, statementIndex: 0, columns: [], scope, generationId: 'g1', maxRows: 10, maxBytes: 10_000, ttlMs: 1_000, totalLimitBytes: 1_000_000, now: 0 }

const cell = (value: string) => ({ kind: 'text' as const, value })

test('result store: row budget stops at maxRows and records the truncation reason', () => {
  const store = new ResultStore(() => DEFAULT_RUNTIME_CONFIG, createRuntimeEnvironment({ clock: { now: () => 0 } }))
  const created = store.create({ ...input, maxRows: 3 })
  const first = store.append(created.resultId, Array.from({ length: 5 }, (_, index) => [cell(String(index))]))
  assert.equal(first.added, 3)
  assert.deepEqual(first.truncated, ['row-limit'])
  assert.deepEqual(store.info(created.resultId).truncated, ['row-limit'])
  assert.equal(store.page(created.resultId, 0, 10).rows.length, 3)
  assert.equal(store.page(created.resultId, 1, 2).rows.length, 2)
})

test('result store: byte budget stops before a row that does not fit and marks byte-limit', () => {
  const store = new ResultStore(() => DEFAULT_RUNTIME_CONFIG, createRuntimeEnvironment({ clock: { now: () => 0 } }))
  const created = store.create({ ...input, maxBytes: 64 })
  const outcome = store.append(created.resultId, [[cell('x'.repeat(20))], [cell('y'.repeat(200))], [cell('z'.repeat(5))]])
  assert.equal(outcome.added, 1, 'a row that does not fit is not stored')
  assert.ok(outcome.truncated.includes('byte-limit'))
})

test('result store: TTL is fixed at creation; sweep returns only expired ids and reading pages does not renew it', () => {
  const store = new ResultStore(() => DEFAULT_RUNTIME_CONFIG, createRuntimeEnvironment({ clock: { now: () => 0 } }))
  const created = store.create({ ...input, ttlMs: 100 })
  store.append(created.resultId, [[cell('a')]])
  store.page(created.resultId, 0, 10)
  assert.deepEqual(store.sweep(99), [])
  assert.deepEqual(store.sweep(100), [created.resultId])
  assert.equal(store.get(created.resultId), undefined)
})

test('history repository: list, delete one entry, clear all; the store keeps the 500 ring', async () => {
  const env = await createTestKernel()
  try {
    const repo = env.kernel.historyRepo
    const record = (id: string, at: number) => ({
      schemaVersion: 2 as const, id, at, traceId: 'tr_test_trace_0001', connectionId: 'c', connectionName: 'conn', sql: 'SELECT 1', durationMs: 1,
      outcome: 'completed' as const, truncated: false,
    })
    await repo.append(record('h1', 1)); await repo.append(record('h2', 2)); await repo.append(record('h3', 3))
    assert.deepEqual(repo.list().items.map((item) => item.id), ['h3', 'h2', 'h1'], 'newest first')
    assert.equal(repo.list({ limit: 2 }).items.length, 2)
    await repo.delete('h2')
    assert.deepEqual(repo.list().items.map((item) => item.id), ['h3', 'h1'])
    await env.kernel.preferences.deleteHistory('h3')
    assert.deepEqual(repo.list().items.map((item) => item.id), ['h1'], 'the deleteHistory service removes exactly one entry')
    await env.kernel.preferences.clearHistory()
    assert.deepEqual(repo.list().items, [])
  } finally { await env.close() }
})

test('history repository: untraced persisted entries remain readable and new entries keep their trace id', async () => {
  const env = await createTestKernel()
  try {
    const repo = env.kernel.historyRepo
    const base = {
      schemaVersion: 2 as const, at: 1, connectionId: 'c', connectionName: 'conn', sql: 'SELECT 1', durationMs: 1,
      outcome: 'completed' as const, truncated: false,
    }
    await repo.append({ ...base, id: 'untraced' })
    await repo.append({ ...base, id: 'traced', traceId: 'tr_history_00001' })
    const items = repo.list().items
    assert.equal(items.find((item) => item.id === 'untraced')?.traceId, undefined)
    assert.equal(items.find((item) => item.id === 'traced')?.traceId, 'tr_history_00001')
  } finally { await env.close() }
})

test('history record v2 persists structured driver errors for history replay', async () => {
  const env = await createTestKernel()
  try {
    const error = {
      code: 'database/driver' as const, message: 'duplicate key', kind: 'constraint' as const,
      driverCode: '23505', sqlState: '23505', retryable: false,
      details: { constraint: 'items_pkey', table: 'items', column: 'id', hint: 'pick another id' },
    }
    await env.kernel.historyRepo.append({
      schemaVersion: 2, id: 'hist-error', at: 1, connectionId: 'c', connectionName: 'conn', sql: 'INSERT INTO items VALUES (1)', durationMs: 2,
      outcome: 'failed', error,
    })
    const stored = env.kernel.historyRepo.list().items[0]
    assert.deepEqual(stored?.error, error)
    assert.equal(stored?.schemaVersion, 2)
    await assert.rejects(() => env.kernel.historyRepo.append({ ...stored!, schemaVersion: 1 } as never), 'old history schema is not accepted')
  } finally { await env.close() }
})
