/**
 * The streaming export (M4 round 14): the row writers spell cells like the client's exporters; the service
 * re-runs a result's statement off a fresh cursor, streams the file in base64 chunks, and gives the
 * connection back — also when the client cancels.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, type ExportStreamEvent } from '../../src/shared/index.ts'
import { createRowWriter, exportFilename } from '../../src/host/domain/export-writer.ts'
import { EXPORT_BATCH } from '../../src/host/domain/service.ts'
import { callerFromAuthenticatedPeer } from '../../src/host/domain/index.ts'
import { cut, makeHarness, runAll, rows } from '../helpers/fakes.ts'

const OWNER = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
const COLUMNS = [{ name: 'id', type: 'INT' }, { name: 'name', type: 'VARCHAR' }, { name: 'note', type: 'TEXT' }]
const DATA = [[1, 'a', 'x,y'], [2, 'b"q', null], [3, 'c', 'line\nbreak']] as const

function resultIdOf(events: readonly { readonly type: string }[]): string {
  const created = events.find((event) => event.type === 'result/created') as { resultId: string } | undefined
  if (created === undefined) throw new Error('no result/created')
  return created.resultId
}

function text(events: readonly ExportStreamEvent[]): string {
  return events.filter((event) => event.type === 'export/chunk').map((event) => (event as { data: string }).data).map((data) => Buffer.from(data, 'base64').toString('utf8')).join('')
}

test('export writer: csv is RFC 4180 with a BOM and CRLF; json is an array of pretty objects; insert batches rows per statement and ends the last one', () => {
  const csv = createRowWriter('csv', COLUMNS, { engine: 'mysql' })
  assert.equal(csv.head() + DATA.map((row) => csv.row(row)).join('') + csv.tail(),
    '\uFEFFid,name,note\r\n1,a,"x,y"\r\n2,"b""q",\r\n3,c,"line\nbreak"\r\n')
  const json = createRowWriter('json', COLUMNS, { engine: 'mysql' })
  assert.equal(json.head() + DATA.map((row) => json.row(row)).join('') + json.tail(),
    '[\n  {\n    "id": 1,\n    "name": "a",\n    "note": "x,y"\n  },\n  {\n    "id": 2,\n    "name": "b\\"q",\n    "note": null\n  },\n  {\n    "id": 3,\n    "name": "c",\n    "note": "line\\nbreak"\n  }\n]\n')
  const insert = createRowWriter('insert', COLUMNS, { engine: 'postgres', table: 'public.items', rowsPerStatement: 2 })
  assert.equal(insert.head(), '')
  assert.equal(insert.row(DATA[0]), '', 'the statement waits for its batch')
  assert.equal(insert.row(DATA[1]), 'INSERT INTO "public"."items" ("id", "name", "note") VALUES\n  (1, \'a\', \'x,y\'),\n  (2, \'b"q\', NULL);\n')
  assert.equal(insert.row(DATA[2]), '')
  assert.equal(insert.tail(), 'INSERT INTO "public"."items" ("id", "name", "note") VALUES\n  (3, \'c\', \'line\nbreak\');\n', 'the remainder is flushed at the end')
  const empty = createRowWriter('insert', COLUMNS, { engine: 'mysql', table: 'items' })
  assert.equal(empty.tail(), '-- INSERT INTO `items` (`id`, `name`, `note`) — no rows\n')
  assert.throws(() => createRowWriter('insert', COLUMNS, { engine: 'mysql' }), /table name/)
  assert.deepEqual(exportFilename('csv', new Date('2026-12-21T08:09:10Z')), { filename: 'export-20261221-080910.csv', mime: 'text/csv;charset=utf-8' })
})

test('export stream: the statement runs again on a dedicated connection, the file streams in chunks off the cursor, and the connection goes back', async () => {
  const source = () => cut([['id', 'INT'], ['name', 'VARCHAR'], ['note', 'TEXT']], [[1, 'a', 'x,y'], [2, 'b"q', null]], [[[3, 'c', 'line\nbreak']]], 'offset')
  // The run that produced the result; its statement is what the export re-runs.
  const { service, adapter } = await makeHarness({ script: [source().outcome, source().outcome] })
  const resultId = resultIdOf(await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT id, name, note FROM items', database: 'app' }))
  const events: ExportStreamEvent[] = []
  for await (const event of service.exportStream(OWNER, { runId: 'run-1', resultId, format: 'csv' })) events.push(event)
  const started = events[0]!
  assert.equal(started.type, 'export/started')
  if (started.type !== 'export/started') return
  assert.deepEqual(started.columns.map((column) => column.name), ['id', 'name', 'note'])
  assert.match(started.filename, /^export-\d{8}-\d{6}\.csv$/)
  assert.equal(text(events), '\uFEFFid,name,note\r\n1,a,"x,y"\r\n2,"b""q",\r\n3,c,"line\nbreak"\r\n')
  const done = events.at(-1)!
  assert.equal(done.type, 'export/done')
  if (done.type !== 'export/done') return
  assert.equal(done.rows, 3)
  assert.equal(done.bytes, Buffer.byteLength(text(events), 'utf8'))
  // The export's own connection: opened in the run's database, asked for the statement verbatim, closed afterwards.
  const exportConnection = adapter.connections[1]!
  assert.equal(exportConnection.executed[0], 'SELECT id, name, note FROM items')
  assert.equal(exportConnection.calls[0]?.options.maxRows, EXPORT_BATCH)
  assert.equal(exportConnection.calls[0]?.options.transactionEffect, 'none')
  assert.equal(exportConnection.closed, true)
  assert.equal(adapter.lastResolved?.database, 'app')
})

test('export stream: a cancelled stream stops between batches, drops what it had, and still gives the connection back; bad requests are refused by name', async () => {
  const source = () => cut([['id', 'INT']], [[1]], [[[2]], [[3]], [[4]]])
  const { service, adapter } = await makeHarness({ script: [source().outcome, source().outcome] })
  const resultId = resultIdOf(await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT id FROM t' }))
  const controller = new AbortController()
  const events: ExportStreamEvent[] = []
  const stream = async (): Promise<void> => {
    for await (const event of service.exportStream(OWNER, { runId: 'run-1', resultId, format: 'json' }, controller.signal)) {
      events.push(event)
      controller.abort('user')
    }
  }
  await assert.rejects(stream(), (error: unknown) => error instanceof DomainError && error.code === 'database/cancelled')
  assert.deepEqual(events.map((event) => event.type), ['export/started', 'export/chunk'], 'the first batch was written, then the cancel bit')
  assert.equal(adapter.connections[1]?.closed, true)
  assert.equal(adapter.connections[1]?.tx.inTransaction(), false)
  await assert.rejects(
    service.exportStream(OWNER, { runId: 'run-1', resultId, format: 'insert' }, new AbortController().signal)[Symbol.asyncIterator]().next(),
    (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request' && error.details.field === 'table',
  )
  await assert.rejects(
    (async () => { for await (const _event of service.exportStream(OWNER, { runId: 'run-1', resultId, format: 'xlsx' } as never)) void _event })(),
    (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request' && error.details.field === 'format',
  )
  await assert.rejects(
    (async () => { for await (const _event of service.exportStream(OWNER, { runId: 'run-1', resultId: 'nope', format: 'csv' })) void _event })(),
    (error: unknown) => error instanceof DomainError && error.code === 'database/result-expired',
  )
})

test('export stream: a result whose statement is not a plain read is refused before anything executes, and the connection goes back', async () => {
  // The run's report carries whatever SQL ran; a `SELECT … FOR UPDATE` is a read with locks.
  const { service, adapter } = await makeHarness({ script: [rows([['id', 'INT']], [[1]])] })
  const resultId = resultIdOf(await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT id FROM t FOR UPDATE' }))
  await assert.rejects(
    (async () => { for await (const _event of service.exportStream(OWNER, { runId: 'run-1', resultId, format: 'csv' })) void _event })(),
    (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request' && error.details.field === 'sql',
  )
  assert.equal(adapter.connections.length, 2, 'the export connection was opened for the classification')
  assert.equal(adapter.connections[1]?.executed.length, 0, 'and nothing ran on it')
  assert.equal(adapter.connections[1]?.closed, true)
})
