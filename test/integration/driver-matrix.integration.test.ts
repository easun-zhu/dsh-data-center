/**
 * Real-database matrix (方案 §12.3). Skipped with an explicit reason unless the server URL is set:
 *   DC_MYSQL_URL  DC_PG14_URL  DC_PG17_URL  DC_ORACLE_URL  DC_OB_URL  DC_OB_ORACLE_URL
 * URL forms: mysql://user:pass@host:port/db  postgres://user:pass@host:port/db  oracle://user:pass@host:port/service
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectRequest, DriverContribution, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'

interface Target { readonly name: string; readonly env: string; readonly driver: string; readonly product: string; readonly kind: 'mysql' | 'postgres' | 'oracle' }
const TARGETS: readonly Target[] = [
  { name: 'MySQL', env: 'DC_MYSQL_URL', driver: 'mysql2', product: 'mysql', kind: 'mysql' },
  { name: 'PostgreSQL 14', env: 'DC_PG14_URL', driver: 'postgres', product: 'postgres', kind: 'postgres' },
  { name: 'PostgreSQL 17', env: 'DC_PG17_URL', driver: 'postgres', product: 'postgres', kind: 'postgres' },
  { name: 'Oracle', env: 'DC_ORACLE_URL', driver: 'oracledb', product: 'oracle', kind: 'oracle' },
  { name: 'OceanBase MySQL', env: 'DC_OB_URL', driver: 'mysql2', product: 'oceanbase-mysql', kind: 'mysql' },
  { name: 'OceanBase Oracle', env: 'DC_OB_ORACLE_URL', driver: 'oracledb', product: 'oceanbase-oracle', kind: 'oracle' },
]

function parseTarget(target: Target, url: string): Pick<ConnectRequest, 'options' | 'secrets'> {
  const parsed = new URL(url)
  const user = decodeURIComponent(parsed.username)
  const password = decodeURIComponent(parsed.password)
  const host = parsed.hostname
  const port = Number(parsed.port || (target.kind === 'mysql' ? 3306 : target.kind === 'postgres' ? 5432 : 1521))
  if (target.kind === 'oracle') {
    const service = parsed.pathname.replace(/^\/+/, '')
    return { options: { host, port, user, service, tls: 'disabled' }, secrets: password === '' ? {} : { password } }
  }
  const database = parsed.pathname.replace(/^\/+/, '')
  const options = target.kind === 'mysql'
    ? { host, port, user, tls: 'disabled', ...(database === '' ? {} : { database }) }
    : { host, port, user, ...(database === '' ? {} : { database }), ssl: 'disabled' }
  return { options, secrets: password === '' ? {} : { password } }
}

async function loadContribution(target: Target): Promise<DriverContribution> {
  if (target.driver === 'mysql2') return (await import('../../packages/driver-mysql/src/index.ts')).contribution as DriverContribution
  if (target.driver === 'postgres') return (await import('../../packages/driver-postgres/src/index.ts')).contribution as DriverContribution
  return (await import('../../packages/driver-oracle/src/index.ts')).contribution as DriverContribution
}

function connectRequest(target: Target, url: string): ConnectRequest {
  const { options, secrets } = parseTarget(target, url)
  return {
    connectionId: 'integration', revision: 1, driverId: driverId(target.driver), productId: productId(target.product),
    options, secrets, namespace: [], access: 'read-write',
    timeouts: { connectMs: 20_000, statementMs: 20_000 }, signal: new AbortController().signal,
  }
}

function firstCellText(outcome: { rows: readonly (readonly { kind: string; value?: unknown }[])[] }): string {
  const cell = outcome.rows[0]?.[0]
  if (cell === undefined) return ''
  if ('value' in cell) return String(cell.value)
  return ''
}

for (const target of TARGETS) {
  const url = process.env[target.env]
  test(`${target.name}: connect, probe and a trivial read against the real server (${target.env})`, { skip: url === undefined || url === '' ? `${target.env} is not set` : false }, async () => {
    const contribution = await loadContribution(target)
    const runtime = (await contribution.load(target.product)) as ProductRuntime
    const request = connectRequest(target, url!)
    const session = await runtime.connect(request)
    try {
      const probe = await session.probe(new AbortController().signal)
      assert.equal(typeof probe.serverVersion, 'string')
      assert.ok(probe.serverVersion.length > 0)
      const sql = target.kind === 'oracle' ? 'SELECT 1 AS n FROM dual' : 'SELECT 1 AS n'
      const outcome = await session.execute({ sql, maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: new AbortController().signal })
      assert.equal(outcome.rows.length, 1)
      assert.equal(firstCellText(outcome), '1')
      assert.equal(outcome.columns.length, 1)
      if (target.kind === 'postgres') {
        // result.continue must be a real server-side portal: one execution, look-ahead carried
        // across pages, and the same session reusable once the cursor is exhausted.
        const cursorSignal = new AbortController().signal
        const collected: string[] = []
        const collect = (rows: readonly (readonly { kind: string; value?: unknown }[])[]): void => {
          for (const row of rows) collected.push(firstCellText({ rows: [row] }))
        }
        const first = await session.execute({
          sql: 'SELECT g AS n FROM generate_series(1, 5) AS g ORDER BY g',
          maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: cursorSignal,
        })
        assert.equal(first.columns.length, 1)
        assert.equal(first.rows.length, 2)
        assert.equal(first.hasMore, true)
        assert.equal(first.continuation, true)
        collect(first.rows)
        let hasMore: boolean = first.hasMore
        while (hasMore) {
          const chunk = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: cursorSignal })
          collect(chunk.rows)
          hasMore = chunk.hasMore
        }
        assert.deepEqual(collected, ['1', '2', '3', '4', '5'])
        const after = await session.execute({ sql: 'SELECT 2 AS n', maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: cursorSignal })
        assert.equal(firstCellText(after), '2')
      }
      if (session.facets.catalog !== undefined) {
        const namespaces = await session.facets.catalog.namespaces(new AbortController().signal)
        assert.ok(Array.isArray(namespaces))
        // The object query includes the optional comment / rowsEstimate metadata: exercise it against
        // the real server so a bad catalog SQL fails here instead of only in the driver's mock.
        const pick = namespaces.find((namespace) => namespace.isDefault === true) ?? namespaces[0]
        if (pick !== undefined) {
          const objects = await session.facets.catalog.objects([pick.name], new AbortController().signal)
          assert.ok(Array.isArray(objects))
          for (const object of objects) {
            assert.equal(typeof object.name, 'string')
            if (object.comment !== undefined) assert.equal(typeof object.comment, 'string')
            if (object.rowsEstimate !== undefined) assert.equal(typeof object.rowsEstimate, 'number')
          }
        }
      }
      if (session.facets.transaction !== undefined) {
        await session.facets.transaction.begin(new AbortController().signal)
        await session.facets.transaction.rollback(new AbortController().signal)
      }
    } finally {
      await session.close().catch(() => undefined)
    }
  })
}

test('integration matrix: an unknown product or driver is refused without opening a connection', async () => {
  const contribution = await (await import('../../packages/driver-mysql/src/index.ts')).contribution as DriverContribution
  await assert.rejects(() => contribution.load('does-not-exist'))
})
