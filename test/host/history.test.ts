/**
 * Execution history (M4 round 6, D29): the pure rules (key format, the 64 KB clip with its flag, the
 * 500-row ring, newest-first paging with a `before` cursor) against fake keys; the repository over the
 * fake storage domain, which enforces the per-record key alphabet; and the write point in
 * DatabaseService.runManual — a manual run ends completed / failed / cancelled with its duration, while a
 * disabled switch, an Agent run, a table-edit apply and the grid's own read leave the table empty.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { HISTORY_KEEP, HISTORY_SQL_MAX, DomainError } from '../../src/shared/index.ts'
import { callerFromAuthenticatedPeer, callerFromToolInvocation, ExecutionHistory, clipHistorySql, historyEntryOf, historyKey, pageHistory, trimHistoryKeys } from '../../src/host/domain/index.ts'
import { DomainHistoryStore } from '../../src/host/storage/index.ts'
import { FAKE_BROWSE, makeHarness, rows, runAll, status, hang } from '../helpers/fakes.ts'
import { DSH_SAFE_KEY_RE, fakeDataCenterDomain } from '../helpers/fake-domain.ts'

const OWNER = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
const T0 = 1_763_000_000_000

async function codeOf(work: Promise<unknown>): Promise<string> {
  try { await work; return 'resolved' } catch (error) { return error instanceof DomainError ? error.code : String(error) }
}

/** A harness whose service records into a history over the fake storage domain; `now` drives both clocks when given. */
async function historyHarness(
  options: Parameters<typeof makeHarness>[0] = {},
  historyOptions: { enabled?: () => boolean | Promise<boolean>; now?: () => number } = {},
) {
  const domain = fakeDataCenterDomain()
  const store = new DomainHistoryStore(domain)
  const history = new ExecutionHistory(store, historyOptions)
  const harness = await makeHarness({ ...options, history })
  return { ...harness, store, table: domain.tables.history, entries: () => store.list({ connectionId: null, limit: 10 }) }
}

test('historyKey: 13 digits of time, 4 of sequence, only the per-record key alphabet — and key order is time order', () => {
  assert.equal(String(T0).length, 13, 'the fixture is a 13-digit epoch (every date until 2286)')
  assert.equal(historyKey(T0, 7), '1763000000000-0007')
  assert.equal(historyKey(0, 0), '0000000000000-0000')
  assert.equal(historyKey(999, 42), '0000000000999-0042', 'shorter times are left-padded')
  assert.equal(historyKey(T0, 10_001), '1763000000000-0001', 'the sequence wraps at 10 000')
  assert.equal(historyKey(-5, 3), '0000000000000-0003', 'a negative time reads as 0')
  for (const key of [historyKey(Date.now(), 1), historyKey(1, 9999), historyKey(999_999_999_999_999, 12), historyKey(T0, 10_000)]) assert.match(key, DSH_SAFE_KEY_RE)
  const keys = [historyKey(T0 + 2, 0), historyKey(T0, 5), historyKey(T0, 1), historyKey(999, 9)]
  assert.deepEqual([...keys].sort(), [historyKey(999, 9), historyKey(T0, 1), historyKey(T0, 5), historyKey(T0 + 2, 0)])
})

test('clipHistorySql: up to 64 KB of UTF-8 stays as is; beyond, the longest prefix that fits, never inside a code point', () => {
  const exact = 'x'.repeat(HISTORY_SQL_MAX)
  assert.deepEqual(clipHistorySql(exact), { sql: exact, truncated: false })
  assert.deepEqual(clipHistorySql(''), { sql: '', truncated: false })
  const ascii = clipHistorySql(`${exact}y`)
  assert.equal(ascii.truncated, true)
  assert.equal(ascii.sql.length, HISTORY_SQL_MAX, 'ASCII is cut at exactly the limit')
  // Three bytes per character: 21 845 fit (65 535 bytes), the next one would cross the line.
  const cjk = clipHistorySql('数'.repeat(21_850))
  assert.equal(cjk.truncated, true)
  assert.equal(cjk.sql.length, Math.floor(HISTORY_SQL_MAX / 3))
  assert.equal(Buffer.byteLength(cjk.sql, 'utf8') <= HISTORY_SQL_MAX, true)
  // A cut between the two halves of a surrogate pair would leave a dangling high surrogate: the pair goes whole.
  const emoji = clipHistorySql('😀'.repeat(40_000))
  assert.equal(emoji.truncated, true)
  assert.equal(emoji.sql.length % 2, 0)
  assert.equal(emoji.sql.endsWith('😀'), true)
  assert.equal(Buffer.byteLength(emoji.sql, 'utf8'), HISTORY_SQL_MAX)
  // The running row carries the clipped text and the flag, so the UI never shows a cut as the whole script.
  const entry = historyEntryOf({ at: T0, connectionId: 'c1', database: 'app', sql: `${exact}y` })
  assert.equal(entry.truncated, true)
  assert.equal(entry.sql.length, HISTORY_SQL_MAX)
  assert.equal(entry.state, 'running')
  assert.equal(Object.isFrozen(entry), true)
  assert.equal(historyEntryOf({ at: T0, connectionId: 'c1', database: 'app', sql: 'SELECT 1' }).truncated, false)
})

test('trimHistoryKeys: the ring keeps the newest 500 keys and names the oldest beyond them, oldest first', () => {
  const keys = (count: number): string[] => Array.from({ length: count }, (_, index) => historyKey(T0 + index * 1000, 0))
  assert.equal(HISTORY_KEEP, 500)
  assert.deepEqual(trimHistoryKeys([]), [])
  assert.deepEqual(trimHistoryKeys(keys(HISTORY_KEEP)), [])
  const over = keys(HISTORY_KEEP + 3)
  const stale = trimHistoryKeys([...over].reverse())
  assert.deepEqual(stale, over.slice(0, 3), 'the three oldest, whatever order the keys came in')
  assert.deepEqual(trimHistoryKeys(over), over.slice(0, 3))
})

test('pageHistory: newest first, filtered by connection, strictly below the before cursor, at most limit rows', () => {
  const record = (connectionId: string, sql: string) => ({ at: 1, connectionId, database: 'app', sql, state: 'completed' as const, truncated: false })
  const keyAt = (minutes: number): string => historyKey(T0 + minutes * 60_000, 0)
  const table: readonly (readonly [string, ReturnType<typeof record>])[] = [
    [keyAt(5), record('c1', 'e')], [keyAt(1), record('c2', 'a')], [keyAt(4), record('c2', 'd')], [keyAt(2), record('c1', 'b')], [keyAt(3), record('c1', 'c')],
  ]
  const page = pageHistory(table, { limit: 100 })
  assert.deepEqual(page.map((entry) => entry.sql), ['e', 'd', 'c', 'b', 'a'])
  assert.deepEqual(page.map((entry) => entry.key), [keyAt(5), keyAt(4), keyAt(3), keyAt(2), keyAt(1)])
  assert.ok(page.every((entry) => Object.isFrozen(entry) && entry.state === 'completed' && entry.database === 'app'), 'a page entry is the record plus its key')
  assert.deepEqual(pageHistory(table, { connectionId: 'c1', limit: 100 }).map((entry) => entry.sql), ['e', 'c', 'b'])
  assert.deepEqual(pageHistory(table, { connectionId: 'c1', limit: 2 }).map((entry) => entry.sql), ['e', 'c'])
  assert.deepEqual(pageHistory(table, { connectionId: 'c1', limit: 2, before: keyAt(3) }).map((entry) => entry.sql), ['b'], 'strictly below the cursor')
  assert.deepEqual(pageHistory(table, { connectionId: 'c1', limit: 2, before: keyAt(2) }), [], 'nothing older: the end')
  assert.deepEqual(pageHistory(table, { connectionId: 'c9', limit: 10 }), [], 'a connection without runs')
  assert.deepEqual(pageHistory([], { limit: 10 }), [])
})

test('ExecutionHistory: begin writes a running row under a path-safe key, finish settles it with duration and error code; the ring is trimmed after every write', async () => {
  const domain = fakeDataCenterDomain()
  const table = domain.tables.history
  let now = T0
  const history = new ExecutionHistory(new DomainHistoryStore(domain), { now: () => now })
  const run = await history.begin({ connectionId: 'c1', database: 'app', sql: 'SELECT 1' })
  assert.ok(run !== undefined)
  assert.match(run.key, DSH_SAFE_KEY_RE)
  assert.equal(run.key, historyKey(T0, 1))
  assert.deepEqual(table.get(run.key), { at: T0, connectionId: 'c1', database: 'app', sql: 'SELECT 1', state: 'running', truncated: false })
  now += 42
  await run.finish({ state: 'failed', errorCode: 'database/driver' })
  assert.deepEqual(table.get(run.key), { at: T0, connectionId: 'c1', database: 'app', sql: 'SELECT 1', state: 'failed', durationMs: 42, error: { code: 'database/driver' }, truncated: false })
  now += 5
  await run.finish({ state: 'completed' })
  assert.deepEqual(table.get(run.key), { at: T0, connectionId: 'c1', database: 'app', sql: 'SELECT 1', state: 'completed', durationMs: 47, truncated: false }, 'a second finish replaces the row and drops the error')
  // Two runs get distinct keys; a clock that went backwards never yields a negative duration.
  const second = await history.begin({ connectionId: 'c1', database: 'app', sql: 'SELECT 2' })
  assert.ok(second !== undefined)
  assert.notEqual(second.key, run.key)
  now = T0 + 10
  await second.finish({ state: 'cancelled' })
  assert.equal(table.get(second.key)?.durationMs, 0)
  // The ring: 500 more rows land between the first two by key order, so once the 502nd is written the oldest
  // two go — the first row among them — while the newest stays.
  for (let index = 0; index < HISTORY_KEEP; index += 1) await history.begin({ connectionId: 'c1', database: 'app', sql: `SELECT ${index}` })
  assert.equal(table.size, HISTORY_KEEP)
  assert.equal(table.get(run.key), undefined, 'the oldest rows went first')
  assert.equal(table.get(second.key)?.state, 'cancelled', 'the newest row survived the trim')
  assert.equal(Object.isFrozen(table.get(second.key)), true, 'the record is frozen like every other Domain value')
})

test('ExecutionHistory: a switch that reads off writes nothing; a switch that cannot be read means on; a failing store costs the row, never the run', async () => {
  const domain = fakeDataCenterDomain()
  const store = new DomainHistoryStore(domain)
  const off = new ExecutionHistory(store, { enabled: () => false })
  assert.equal(await off.begin({ connectionId: 'c1', database: 'app', sql: 'SELECT 1' }), undefined)
  assert.equal(domain.tables.history.size, 0)
  const unreadable = new ExecutionHistory(store, { enabled: () => Promise.reject(new Error('preferences unreadable')) })
  const run = await unreadable.begin({ connectionId: 'c1', database: 'app', sql: 'SELECT 1' })
  assert.ok(run !== undefined, 'the default is on')
  assert.equal(domain.tables.history.size, 1)
  const broken = new ExecutionHistory({
    put: async () => { throw new Error('disk full') },
    delete: async () => undefined,
    keys: async () => { throw new Error('disk full') },
  })
  assert.equal(await broken.begin({ connectionId: 'c1', database: 'app', sql: 'SELECT 1' }), undefined, 'the run goes on without its row')
})

test('DomainHistoryStore: rows round-trip under path-safe keys; list is newest first with the default limit of 100; delete and clear', async () => {
  const domain = fakeDataCenterDomain()
  const store = new DomainHistoryStore(domain)
  const table = domain.tables.history
  const record = (connectionId: string, sql: string) => ({ at: 1, connectionId, database: 'app', sql, state: 'completed' as const, truncated: false })
  const keyAt = (minutes: number): string => historyKey(T0 + minutes * 60_000, 0)
  assert.deepEqual(await store.keys(), [])
  await store.put(keyAt(5), record('c1', 'e'))
  await store.put(keyAt(1), record('c2', 'a'))
  await store.put(keyAt(4), record('c2', 'd'))
  await store.put(keyAt(2), record('c1', 'b'))
  await store.put(keyAt(3), record('c1', 'c'))
  assert.deepEqual([...(await store.keys())].sort(), [keyAt(1), keyAt(2), keyAt(3), keyAt(4), keyAt(5)])
  assert.deepEqual(table.get(keyAt(5)), record('c1', 'e'))
  const all = await store.list({ connectionId: null, limit: 100 })
  assert.deepEqual(all.map((entry) => [entry.key, entry.sql]), [[keyAt(5), 'e'], [keyAt(4), 'd'], [keyAt(3), 'c'], [keyAt(2), 'b'], [keyAt(1), 'a']])
  assert.deepEqual((await store.list({ connectionId: 'c1', limit: 100 })).map((entry) => entry.sql), ['e', 'c', 'b'])
  assert.deepEqual((await store.list({ connectionId: 'c1', limit: 2, before: keyAt(3) })).map((entry) => entry.sql), ['b'])
  assert.deepEqual(await store.list({ connectionId: 'c1', limit: 2, before: keyAt(2) }), [])
  assert.equal((await store.list({})).length, 5, 'no arguments: every connection, the default limit')
  assert.equal((await store.list({ limit: HISTORY_KEEP * 2 })).length, 5, 'a limit above the ring is capped, not refused')
  assert.equal(await codeOf(store.list({ limit: 0 })), 'database/invalid-request')
  assert.equal(await codeOf(store.list({ limit: 1.5 })), 'database/invalid-request')
  assert.equal(await codeOf(store.list({ limit: '10' as never })), 'database/invalid-request')
  assert.equal(await codeOf(store.list({ before: 'a/b' })), 'database/invalid-request', 'a key is a file name here')
  assert.equal(await codeOf(store.list({ connectionId: '' })), 'database/invalid-request')
  await store.delete(keyAt(4))
  assert.equal(table.size, 4)
  await store.delete(keyAt(4))
  assert.equal(table.size, 4, 'an unknown key is a no-op, as in the per-record unit')
  assert.equal(await codeOf(store.delete('a/b')), 'database/invalid-request')
  await store.clear()
  assert.equal(table.size, 0)
  await store.clear()
  assert.equal(table.size, 0, 'clearing an empty table is fine')
})

test('runManual records one row: running while the run goes, then completed with its duration, the database it ran in and the script as sent', async () => {
  const clock = { now: T0 }
  const { service, entries } = await historyHarness(
    { script: [async () => { clock.now += 7; return rows([['n', 'INT']], [['1']]) }] },
    { now: () => clock.now },
  )
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT 1', database: 'app' })
  assert.equal(events.at(-1)?.type, 'run/completed')
  const [entry, extra] = await entries()
  assert.equal(extra, undefined, 'one row per run, not per statement')
  assert.deepEqual(entry, { key: historyKey(T0, 1), at: T0, connectionId: 'c1', database: 'app', sql: 'SELECT 1', durationMs: 7, state: 'completed', truncated: false })
  // Absent database = the connection's configured default; a multi-statement script is one row with the whole text.
  clock.now += 100
  await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT 1;\nSELECT 2' })
  const [second] = await entries()
  assert.equal(second.database, 'test')
  assert.equal(second.sql, 'SELECT 1;\nSELECT 2')
  assert.equal(second.key, historyKey(T0 + 107, 2), 'keys follow the clock')
})

test('runManual: a failing statement ends failed with the error code; a refused script is history too — failed with the refusal code', async () => {
  const failing = await historyHarness({ script: [new DomainError('database/driver', 'boom', { code: 'ER_NO_SUCH_TABLE' })] })
  await runAll(failing.service, OWNER, { connectionId: 'c1', sql: 'SELECT * FROM nope' })
  const [entry] = await failing.entries()
  assert.equal(entry.state, 'failed')
  assert.deepEqual(entry.error, { code: 'database/driver' })
  assert.equal(typeof entry.durationMs, 'number')
  // A policy refusal happens before any statement leaves; the user still ran it, so it is still history.
  const readOnly = await historyHarness({ script: [status(1)], caps: { readOnly: true } })
  assert.equal(await codeOf(runAll(readOnly.service, OWNER, { connectionId: 'c1', sql: 'DELETE FROM t' })), 'database/policy-denied')
  const [refused] = await readOnly.entries()
  assert.equal(refused.state, 'failed')
  assert.deepEqual(refused.error, { code: 'database/policy-denied' })
  // A shape error is refused before the connection lookup: nothing to record.
  assert.equal(await codeOf(runAll(readOnly.service, OWNER, { connectionId: 'c1', sql: '   ' })), 'database/invalid-request')
  assert.equal((await readOnly.entries()).length, 1)
  // A run on a lease is recorded like any other run — and so is the refusal of one that names another database than the lease.
  const leased = await historyHarness({ script: [status(1)] })
  await leased.service.beginTx(OWNER, 'tab-1', 'c1', 'app')
  assert.equal(await codeOf(runAll(leased.service, OWNER, { connectionId: 'c1', sql: 'UPDATE t SET x = 1', tabId: 'tab-1' })), 'database/tx-busy')
  assert.equal((await leased.entries())[0]?.error?.code, 'database/tx-busy')
  await runAll(leased.service, OWNER, { connectionId: 'c1', sql: 'UPDATE t SET x = 1', tabId: 'tab-1', database: 'app' })
  assert.equal((await leased.entries())[0]?.state, 'completed')
  assert.equal((await leased.entries())[0]?.database, 'app')
})

test('runManual: a cancelled run ends cancelled on the same key, after the running row was visible', async () => {
  const { service, store, entries } = await historyHarness({ script: [hang()] })
  const collected: import('../../src/shared/index.ts').RunEvent[] = []
  const pumping = (async () => {
    for await (const event of service.runManual(OWNER, { connectionId: 'c1', sql: 'SELECT SLEEP(10)' }, new AbortController().signal)) collected.push(event)
  })()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const [running] = await entries()
  assert.equal(running.state, 'running')
  assert.equal(running.durationMs, undefined)
  assert.equal(await service.cancel(OWNER, 'run-1'), true)
  await pumping
  assert.equal(collected.at(-1)?.type, 'run/cancelled')
  const [cancelled] = await entries()
  assert.equal(cancelled.key, running.key)
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(typeof cancelled.durationMs, 'number')
  assert.equal(cancelled.error, undefined)
  assert.equal((await store.keys()).length, 1)
})

test('runManual: with the switch off nothing is written; an Agent run, a table-edit apply and the grid read never write', async () => {
  const off = await historyHarness({ script: [rows([['n', 'INT']], [['1']])] }, { enabled: () => false })
  await runAll(off.service, OWNER, { connectionId: 'c1', sql: 'SELECT 1' })
  assert.deepEqual(await off.store.keys(), [])

  // The fake adapter hands every connection the same script, so each gesture gets its own harness.
  const agentRun = await historyHarness({ script: [rows([['n', 'INT']], [['1']])], browse: FAKE_BROWSE })
  await agentRun.service.addSessionConnection(OWNER, 'sess-1', 'c1')
  const caller = agentRun.service.callerFromInvocation({ agent: { id: 'sess-1' } })
  const prepared = await agentRun.service.agent.prepare(caller, 'db_read', { sql: 'SELECT 1' })
  assert.equal(prepared.ok, true)
  if (prepared.ok) {
    const result = await agentRun.service.agent.execute(caller, prepared.run, { signal: new AbortController().signal })
    assert.equal(result.state, 'completed', 'the Agent ran its statement')
    assert.equal(result.results[0]?.rows.length, 1)
  }
  assert.deepEqual(await agentRun.store.keys(), [], 'Agent runs are already in the conversation log')

  const edit = await historyHarness({ script: [status(1)], browse: FAKE_BROWSE })
  const request = { connectionId: 'c1', ref: { database: 'app', table: 'orders' }, operations: [{ kind: 'update' as const, original: { id: 1, customer_id: 2, email: null }, changes: { email: 'x@y' } }] }
  const preview = await edit.service.previewTableEdit(OWNER, request)
  const applied = await edit.service.applyTableEdit(OWNER, { ...request, previewDigest: preview.digest })
  assert.deepEqual(applied.affectedRows, [1], 'the apply ran its statement')
  assert.deepEqual(await edit.store.keys(), [], 'a table edit is not a run')

  const grid = await historyHarness({ script: [rows([['id', 'INT']], [[1]])], browse: FAKE_BROWSE })
  const page = await grid.service.readTableRows(OWNER, 'c1', { database: 'app', table: 'orders' })
  assert.equal(page.rows.length, 1, 'the grid read ran its SELECT')
  assert.deepEqual(await grid.store.keys(), [], "the grid's own SELECT is the plugin's statement, not the user's")
})
