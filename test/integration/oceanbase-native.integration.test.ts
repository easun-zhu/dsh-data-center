/**
 * Real OceanBase MySQL mode through the native `driver-oceanbase` pack. Set:
 *
 *   DC_OB_URL=mysql://root@test@127.0.0.1:2881/test
 *
 * This exercises the embedded mysql2 transport directly against OBServer, including the
 * compatibility-mode guard and the OceanBase-specific timeout variable.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CellValue } from '@dsh-data-center/driver-sdk/wire'
import type { DriverSession } from '@dsh-data-center/driver-sdk/runtime'
import { loadProduct } from '../../packages/driver-oceanbase/src/runtime.ts'

const URL_VALUE = process.env['DC_OB_URL'] ?? ''
const ODP_URL = process.env['DC_OB_ODP_URL'] ?? ''
const SKIP: string | false = URL_VALUE === '' ? 'DC_OB_URL is not set' : false
const ODP_SKIP: string | false = ODP_URL === '' ? 'DC_OB_ODP_URL is not set' : false

function cellText(cell: CellValue | undefined): string {
  if (cell === undefined) return ''
  switch (cell.kind) {
    case 'number': case 'int64': case 'decimal': case 'text': return String(cell.value)
    case 'bool': return String(cell.value)
    case 'null': return 'NULL'
    default: return cell.kind
  }
}

function rowsOf(result: { readonly rows: readonly (readonly CellValue[])[] } | undefined): string[][] {
  return result?.rows.map((row) => row.map(cellText)) ?? []
}

test('real native OceanBase MySQL: identity, probe, cursor pages, typed values, catalog, transactions and plans', { skip: SKIP, timeout: 120_000 }, async () => {
  const parsed = new URL(URL_VALUE)
  const decodedUser = decodeURIComponent(parsed.username)
  const at = decodedUser.indexOf('@')
  const user = at >= 0 ? decodedUser.slice(0, at) : decodedUser
  const tenant = at >= 0 ? decodedUser.slice(at + 1) : (process.env['DC_OB_TENANT'] ?? 'test')
  const password = decodeURIComponent(parsed.password)
  const host = parsed.hostname
  const port = Number(parsed.port || 2881)
  const database = parsed.pathname.replace(/^\/+/, '') || 'test'
  const signal = (): AbortSignal => new AbortController().signal
  const runtime = await loadProduct('oceanbase-mysql')

  let session: DriverSession | undefined
  const table = `dc_ni_ob_${Math.random().toString(36).slice(2, 8)}`
  try {
    session = await runtime.connect({
      connectionId: 'native-ob-primary', revision: 1, driverId: 'oceanbase' as never, productId: 'oceanbase-mysql' as never,
      options: { access: 'observer', host, ...(port === 2881 ? {} : { port }), user, tenant, database, tls: 'disabled' },
      secrets: password === '' ? {} : { password }, namespace: [], access: 'read-write',
      timeouts: { connectMs: 30_000, statementMs: 30_000 }, signal: signal(),
    })

    const probe = await session.probe(signal())
    assert.match(probe.serverVersion, /OceanBase/i)
    assert.equal(probe.features['query.execute']?.state, 'supported')
    assert.equal(probe.features['catalog.browse']?.state, 'supported')
    assert.notEqual(probe.features['planner.analyze']?.state, 'unknown', 'EXPLAIN ANALYZE is decided by a real probe')

    const bound = await session.execute({
      sql: 'SELECT ? AS n, ? AS s', params: [{ kind: 'number', value: 7 }, { kind: 'text', value: 'ok' }],
      maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: signal(),
    })
    assert.deepEqual(rowsOf(bound.results[0]?.kind === 'rows' ? bound.results[0] : undefined), [['7', 'ok']])

    await session.execute({ sql: `DROP TABLE IF EXISTS ${table}`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    await session.execute({ sql: `CREATE TABLE ${table} (id INT PRIMARY KEY, name VARCHAR(50), score DECIMAL(10,2))`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    await session.execute({
      sql: `INSERT INTO ${table} (id, name, score) VALUES (1, 'one', 1.50), (2, 'two', 2.50), (3, 'three', 3.50), (4, 'four', 4.50), (5, 'five', 5.50)`,
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    })

    const first = await session.execute({
      sql: `SELECT id, name, score FROM ${table} ORDER BY id`, maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: signal(),
    })
    const firstRows = first.results[0]
    assert.equal(firstRows?.kind, 'rows')
    if (firstRows?.kind !== 'rows') return
    assert.deepEqual(rowsOf(firstRows), [['1', 'one', '1.50'], ['2', 'two', '2.50']])
    assert.equal(firstRows.hasMore, true)
    const second = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
    assert.deepEqual(rowsOf(second), [['3', 'three', '3.50'], ['4', 'four', '4.50']])
    const third = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
    assert.deepEqual(rowsOf(third), [['5', 'five', '5.50']])
    assert.equal(third.hasMore, false)

    const description = await session.facets.catalog!.describe({ namespace: [database], name: table }, signal())
    assert.deepEqual(description.columns.map((column) => column.name), ['id', 'name', 'score'])

    const estimated = await session.facets.planner!.explain(`SELECT * FROM ${table} WHERE id = 1`, { analyze: false, signal: signal() })
    assert.ok(estimated.text.length > 0)

    await session.facets.transaction!.begin(signal(), { isolation: 'read-committed' })
    await session.facets.transaction!.savepoint!('dc_sp', signal())
    await session.facets.transaction!.rollbackTo!('dc_sp', signal())
    await session.facets.transaction!.rollback(signal())
  } finally {
    if (session !== undefined) {
      await session.execute({ sql: `DROP TABLE IF EXISTS ${table}`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }).catch(() => undefined)
      await session.close()
    }
  }
})

test('real native OceanBase MySQL through ODP: tenant#cluster login, proxy routing and the same session contract', { skip: ODP_SKIP, timeout: 120_000 }, async () => {
  const parsed = new URL(ODP_URL)
  const decodedUser = decodeURIComponent(parsed.username)
  const at = decodedUser.indexOf('@')
  const user = at >= 0 ? decodedUser.slice(0, at) : decodedUser
  const tenant = at >= 0 ? decodedUser.slice(at + 1) : (process.env['DC_OB_TENANT'] ?? 'test')
  const cluster = process.env['DC_OB_CLUSTER'] ?? 'obcluster'
  const password = decodeURIComponent(parsed.password)
  const runtime = await loadProduct('oceanbase-mysql')
  const signal = (): AbortSignal => new AbortController().signal
  const session = await runtime.connect({
    connectionId: 'native-ob-odp', revision: 1, driverId: 'oceanbase' as never, productId: 'oceanbase-mysql' as never,
    options: {
      access: 'odp-cluster', host: parsed.hostname, port: Number(parsed.port || 2883), user, tenant, cluster,
      database: parsed.pathname.replace(/^\/+/, '') || 'test', tls: 'disabled',
    },
    secrets: password === '' ? {} : { password }, namespace: [], access: 'read-write',
    timeouts: { connectMs: 30_000, statementMs: 30_000 }, signal: signal(),
  })
  try {
    const probe = await session.probe(signal())
    assert.match(probe.serverVersion, /OceanBase/i)
    const result = await session.execute({
      sql: 'SELECT ? AS n UNION ALL SELECT ? UNION ALL SELECT ? ORDER BY n',
      params: [{ kind: 'number', value: 1 }, { kind: 'number', value: 2 }, { kind: 'number', value: 3 }],
      maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: signal(),
    })
    const first = result.results[0]
    assert.equal(first?.kind, 'rows')
    if (first?.kind !== 'rows') return
    assert.deepEqual(rowsOf(first), [['1'], ['2']])
    const next = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
    assert.deepEqual(rowsOf(next), [['3']])
    await session.facets.transaction!.begin(signal(), { isolation: 'read-committed' })
    await session.facets.transaction!.rollback(signal())
  } finally {
    await session.close()
  }
})
