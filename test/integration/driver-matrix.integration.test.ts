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

/** Text of the first cell of a rows result or chunk. */
function firstCellText(set: { readonly rows: readonly (readonly { kind: string; value?: unknown; raw?: unknown }[])[] }): string {
  const cell = set.rows[0]?.[0]
  if (cell === undefined) return ''
  if ('value' in cell) return String(cell.value)
  if ('raw' in cell) return String(cell.raw)
  return ''
}

function fiveRowsSql(target: Target): string {
  if (target.kind === 'postgres') return 'SELECT g AS n FROM generate_series(1, 5) AS g ORDER BY g'
  if (target.kind === 'oracle') return 'SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 5 ORDER BY LEVEL'
  return 'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 ORDER BY n'
}

async function assertContinuation(
  target: Target,
  session: Pick<Awaited<ReturnType<ProductRuntime['connect']>>, 'execute' | 'facets'>,
): Promise<void> {
  const signal = new AbortController().signal
  const collected: string[] = []
  const collect = (rows: readonly (readonly { kind: string; value?: unknown; raw?: unknown }[])[]): void => {
    for (const row of rows) collected.push(firstCellText({ rows: [row] }))
  }
  const outcome = await session.execute({ sql: fiveRowsSql(target), maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
  const first = outcome.results[0]!
  assert.equal(first.kind, 'rows')
  if (first.kind !== 'rows') return
  assert.equal(first.rows.length, 2)
  // `hasMore` is the one continuation switch: true means the cursor is open.
  assert.equal(first.hasMore, true)
  collect(first.rows)
  let hasMore: boolean = first.hasMore
  while (hasMore) {
    const chunk = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
    collect(chunk.rows)
    hasMore = chunk.hasMore
  }
  assert.deepEqual(collected, ['1', '2', '3', '4', '5'])
  const after = await session.execute({ sql: target.kind === 'oracle' ? 'SELECT 2 AS n FROM dual' : 'SELECT 2 AS n', maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal })
  const afterFirst = after.results[0]!
  assert.equal(firstCellText(afterFirst.kind === 'rows' ? afterFirst : { rows: [] }), '2', 'the same session is reusable after its continuation is exhausted')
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
      const first = outcome.results[0]!
      assert.equal(first.kind, 'rows')
      if (first.kind === 'rows') {
        assert.equal(first.rows.length, 1)
        assert.equal(first.columns.length, 1)
      }
      assert.equal(firstCellText(first.kind === 'rows' ? first : { rows: [] }), '1')
      // All published drivers must provide the result.continue mode they advertise against the
      // real server, including look-ahead and same-session reuse after exhaustion.
      await assertContinuation(target, session)
      if (session.facets.catalog !== undefined) {
        const namespaces = await session.facets.catalog.namespaces(new AbortController().signal)
        assert.ok(Array.isArray(namespaces))
        // The object query includes the optional comment / rowsEstimate metadata: exercise it against
        // the real server so a bad catalog SQL fails here instead of only in the driver's mock.
        const pick = namespaces.find((namespace) => namespace.isDefault === true) ?? namespaces[0]
        if (pick !== undefined) {
          const objects = await session.facets.catalog.objects(pick.path, {}, new AbortController().signal)
          assert.ok(Array.isArray(objects))
          for (const object of objects) {
            assert.equal(typeof object.name, 'string')
            if (object.comment !== undefined) assert.equal(typeof object.comment, 'string')
            if (object.rowsEstimate !== undefined) assert.equal(typeof object.rowsEstimate, 'number')
          }
          if (objects[0] !== undefined) {
            const described = await session.facets.catalog.describe({ namespace: pick.path, name: objects[0].name, kind: objects[0].kind }, new AbortController().signal)
            assert.equal(described.ref.name, objects[0].name)
            assert.ok(Array.isArray(described.columns))
            assert.ok(Array.isArray(described.checkConstraints) && Array.isArray(described.triggers))
          }
        }
      }
      const probeFeature = (id: string): boolean => probe.features[id]?.state === 'supported'
      if (probeFeature('planner.estimated')) {
        assert.ok(session.facets.planner !== undefined)
        const plan = await session.facets.planner!.explain(
          target.kind === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1',
          { analyze: false, signal: new AbortController().signal },
        )
        assert.ok(plan.text.trim().length > 0)
      }
      if (probeFeature('planner.analyze')) {
        // The actual plan really executes the read: the normalized tree must carry runtime statistics.
        const plan = await session.facets.planner!.explain(
          target.kind === 'oracle' ? 'SELECT 1 AS n FROM dual' : 'SELECT 1 AS n',
          { analyze: true, signal: new AbortController().signal },
        )
        assert.ok(plan.text.trim().length > 0)
        assert.ok(plan.tree !== undefined && plan.tree.nodes.some((node) => node.actualRows !== undefined), `actual rows on the plan tree: ${plan.text.slice(0, 200)}`)
      }
      if (probeFeature('catalog.routines') && session.facets.catalog?.routines !== undefined) {
        const namespaces = await session.facets.catalog.namespaces(new AbortController().signal)
        const pick = namespaces.find((namespace) => namespace.isDefault === true) ?? namespaces[0]
        if (pick !== undefined) assert.ok(Array.isArray(await session.facets.catalog.routines(pick.path, {}, new AbortController().signal)))
      }
      if (probeFeature('catalog.search') && session.facets.catalog?.search !== undefined) {
        const namespaces = await session.facets.catalog.namespaces(new AbortController().signal)
        const pick = namespaces.find((namespace) => namespace.isDefault === true) ?? namespaces[0]
        if (pick !== undefined) assert.ok(Array.isArray(await session.facets.catalog.search('a', pick.path, 20, {}, new AbortController().signal)))
      }
      if (probeFeature('session.list')) {
        assert.ok(session.facets.sessions !== undefined)
        assert.ok(Array.isArray(await session.facets.sessions!.list(new AbortController().signal)))
      }
      if (session.facets.transaction !== undefined) {
        const signal = new AbortController().signal
        await session.facets.transaction.begin(signal)
        assert.equal((await session.facets.transaction.status()).open, true)
        await session.execute({ sql: target.kind === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
        const committed = await session.facets.transaction.commit(signal)
        assert.ok(committed.commandTag === 'COMMIT' || committed.commandTag === 'ROLLBACK')
        assert.equal((await session.facets.transaction.status()).open, false)
        await session.facets.transaction.begin(signal)
        await session.execute({ sql: target.kind === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
        await session.facets.transaction.rollback(signal)
        assert.equal((await session.facets.transaction.status()).open, false)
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
