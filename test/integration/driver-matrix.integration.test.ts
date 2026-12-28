/**
 * Real-database matrix (方案 §12.3). Skipped with an explicit reason unless the server URL is set:
 *   DC_MYSQL_URL  DC_PG14_URL  DC_PG17_URL  DC_ORACLE_URL  DC_OB_URL
 * URL forms: mysql://user:pass@host:port/db  postgres://user:pass@host:port/db  oracle://user:pass@host:port/service
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectRequest, DriverContribution, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { DriverError, ExecuteRequest, ResultSet, StatementOutcome } from '@dsh-data-center/driver-sdk/wire'

interface Target { readonly name: string; readonly env: string; readonly driver: string; readonly product: string; readonly kind: 'mysql' | 'postgres' | 'oracle' }
const TARGETS: readonly Target[] = [
  { name: 'MySQL', env: 'DC_MYSQL_URL', driver: 'mysql2', product: 'mysql', kind: 'mysql' },
  { name: 'PostgreSQL 14', env: 'DC_PG14_URL', driver: 'postgres', product: 'postgres', kind: 'postgres' },
  { name: 'PostgreSQL 17', env: 'DC_PG17_URL', driver: 'postgres', product: 'postgres', kind: 'postgres' },
  { name: 'Oracle', env: 'DC_ORACLE_URL', driver: 'oracledb', product: 'oracle', kind: 'oracle' },
  { name: 'OceanBase MySQL', env: 'DC_OB_URL', driver: 'oceanbase', product: 'oceanbase-mysql', kind: 'mysql' },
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
  if (target.driver === 'oceanbase') {
    const [account, tenant] = user.split('@')
    return {
      options: {
        access: 'observer', host, port, user: account ?? '', ...(tenant === undefined ? {} : { tenant }),
        tls: 'prefer', ...(database === '' ? {} : { database }),
      },
      secrets: password === '' ? {} : { password },
    }
  }
  // `prefer` negotiates TLS when the server offers it and falls back to plaintext otherwise; with
  // `disabled` a cold caching_sha2_password cache refuses the handshake (PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED).
  const options = target.kind === 'mysql'
    ? { host, port, user, tls: 'prefer', ...(database === '' ? {} : { database }) }
    : { host, port, user, ...(database === '' ? {} : { database }), ssl: 'disabled' }
  return { options, secrets: password === '' ? {} : { password } }
}

async function loadContribution(target: Target): Promise<DriverContribution> {
  if (target.driver === 'oceanbase') return (await import('../../packages/driver-oceanbase/src/index.ts')).contribution as DriverContribution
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
        assert.equal((await session.facets.transaction.status()).state, 'open')
        await session.execute({ sql: target.kind === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
        const committed = await session.facets.transaction.commit(signal)
        assert.ok(committed.commandTag === 'COMMIT' || committed.commandTag === 'ROLLBACK')
        const committedStatus = await session.facets.transaction.status()
        assert.equal(committedStatus.state, 'ended')
        assert.equal(committedStatus.state === 'ended' ? committedStatus.disposition : undefined, committed.commandTag === 'COMMIT' ? 'committed' : 'rolled-back')
        await session.facets.transaction.begin(signal)
        await session.execute({ sql: target.kind === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
        await session.facets.transaction.rollback(signal)
        assert.deepEqual(await session.facets.transaction.status(), { state: 'ended', disposition: 'rolled-back' })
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

/* -------------------------------------------------------------------------- */
/* PostgreSQL 17 deep matrix (方案 §2 PostgreSQL / §5 PG 项). Only DC_PG17_URL gates these. */
/* -------------------------------------------------------------------------- */

const PG17_URL = process.env.DC_PG17_URL
const pg17Target = TARGETS.find((target) => target.env === 'DC_PG17_URL')!
const PG17_SKIP = PG17_URL === undefined || PG17_URL === '' ? 'DC_PG17_URL is not set' : false
const PG_SCHEMA = 'dc_s3'
const pg17Test = (name: string, body: () => Promise<void>): void => {
  test(`PostgreSQL 17: ${name}`, { skip: PG17_SKIP, timeout: 90_000 }, body)
}

type PgSession = Awaited<ReturnType<ProductRuntime['connect']>>
type RowsResult = Extract<ResultSet, { kind: 'rows' }>
type StatusResult = Extract<ResultSet, { kind: 'status' }>

async function pg17Runtime(): Promise<ProductRuntime> {
  const contribution = await loadContribution(pg17Target)
  return (await contribution.load(pg17Target.product)) as ProductRuntime
}

function pg17Request(url = PG17_URL!, extra: Partial<ConnectRequest> = {}): ConnectRequest {
  return { ...connectRequest(pg17Target, url), namespace: [PG_SCHEMA], access: 'read-write', ...extra }
}

function pgExec(session: PgSession, sql: string, extra: Partial<ExecuteRequest> = {}): Promise<StatementOutcome> {
  return session.execute({ sql, maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: new AbortController().signal, ...extra })
}

function pgRowsOf(outcome: StatementOutcome): RowsResult {
  const set = outcome.results[0]!
  if (set.kind !== 'rows') throw new Error(`expected a rows result, got "${set.kind}"`)
  return set
}
function pgStatusOf(outcome: StatementOutcome): StatusResult {
  const set = outcome.results[0]!
  if (set.kind !== 'status') throw new Error(`expected a status result, got "${set.kind}"`)
  return set
}
/** The failure of a statement as the runtime classifier reports it. */
async function pgFailure(runtime: ProductRuntime, work: Promise<unknown>): Promise<DriverError> {
  const error = await work.then(() => undefined, (reason: unknown) => reason)
  assert.ok(error !== undefined, 'the statement should have failed')
  return runtime.classifyError(error)
}

const PG17_SETUP = [
  'DROP SCHEMA IF EXISTS dc_s3 CASCADE',
  'DROP SERVER IF EXISTS dc_s3_srv CASCADE',
  'CREATE SCHEMA dc_s3',
  "CREATE TYPE dc_s3.mood AS ENUM ('sad', 'ok')",
  'CREATE DOMAIN dc_s3.pos AS integer CHECK (VALUE > 0)',
  'CREATE TYPE dc_s3.pair AS (a integer, b text)',
  'CREATE TYPE dc_s3.floatrange AS RANGE (subtype = double precision)',
  `CREATE TABLE dc_s3.people (
     id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
     name varchar(50) NOT NULL,
     balance numeric(10,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
     mood dc_s3.mood,
     amount dc_s3.pos,
     CONSTRAINT people_name_uniq UNIQUE (name))`,
  'CREATE TABLE dc_s3.audit (id integer, note text)',
  `CREATE FUNCTION dc_s3.log_people() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN INSERT INTO dc_s3.audit VALUES (new.id, 'inserted'); RAISE NOTICE 'logged %', new.id; RETURN new; END $$`,
  'CREATE TRIGGER people_log AFTER INSERT ON dc_s3.people FOR EACH ROW EXECUTE FUNCTION dc_s3.log_people()',
  `CREATE FUNCTION dc_s3.noisy() RETURNS integer LANGUAGE plpgsql AS $$
     BEGIN RAISE NOTICE 'from the function'; RAISE WARNING 'be careful'; RETURN 1; END $$`,
  'CREATE TABLE dc_s3.child (pid integer REFERENCES dc_s3.people (id) ON DELETE CASCADE ON UPDATE SET NULL)',
  'CREATE TABLE dc_s3.events (id integer, created_at date) PARTITION BY RANGE (created_at)',
  "CREATE TABLE dc_s3.events_2024 PARTITION OF dc_s3.events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')",
  'CREATE INDEX people_name_desc ON dc_s3.people (name DESC NULLS LAST)',
  "COMMENT ON TABLE dc_s3.people IS 'people table'",
  "COMMENT ON COLUMN dc_s3.people.name IS 'full name'",
  "CREATE FUNCTION dc_s3.add(a integer, b integer) RETURNS integer LANGUAGE sql AS 'SELECT $1 + $2'",
  "CREATE FUNCTION dc_s3.add(a text, b text) RETURNS text LANGUAGE sql AS 'SELECT $1 || $2'",
  "CREATE PROCEDURE dc_s3.noop() LANGUAGE sql AS 'SELECT 1'",
  'CREATE TABLE dc_s3.acct (id integer PRIMARY KEY, balance integer NOT NULL)',
  'INSERT INTO dc_s3.acct VALUES (1, 100)',
  'CREATE TABLE dc_s3.private (secret text)',
  "INSERT INTO dc_s3.private VALUES ('hidden')",
  "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dc_s3_limited') THEN CREATE ROLE dc_s3_limited LOGIN; END IF; END $$",
  'GRANT USAGE ON SCHEMA dc_s3 TO dc_s3_limited',
  'GRANT SELECT ON dc_s3.people TO dc_s3_limited',
]

async function pg17Setup(): Promise<{ runtime: ProductRuntime; session: PgSession }> {
  const runtime = await pg17Runtime()
  const session = await runtime.connect(pg17Request())
  for (const sql of PG17_SETUP) await pgExec(session, sql)
  return { runtime, session }
}

pg17Test('aborted transaction commit answers ROLLBACK; savepoints recover the block; isolation and read-only begin reach the server', async () => {
  const { runtime, session } = await pg17Setup()
  try {
    const tx = session.facets.transaction!
    const signal = new AbortController().signal
    assert.deepEqual(await tx.status(), { state: 'none' })
    await tx.begin(signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false })
    const division = await pgFailure(runtime, pgExec(session, 'SELECT 1/0'))
    assert.equal(division.kind, 'data')
    assert.equal(division.sqlState, '22012')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: true }, 'ReadyForQuery E: only ROLLBACK is accepted')
    const aborted = await pgFailure(runtime, pgExec(session, 'SELECT 1'))
    assert.equal(aborted.kind, 'data')
    assert.equal(aborted.sqlState, '25P02', 'a statement inside the aborted block fails with in_failed_sql_transaction')
    // COMMIT of an aborted block is not an error: the server answers with the ROLLBACK tag.
    assert.deepEqual(await tx.commit(signal), { commandTag: 'ROLLBACK' })
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })

    // Savepoints: a failure after SAVEPOINT is undone by ROLLBACK TO, which also clears the aborted state.
    await tx.begin(signal)
    await tx.savepoint!('sp1', signal)
    await pgExec(session, 'CREATE TABLE dc_s3.tx_sp (id integer)')
    await pgFailure(runtime, pgExec(session, 'SELECT 1/0'))
    const abortedStatus = await tx.status()
    assert.equal(abortedStatus.state, 'open')
    assert.equal(abortedStatus.state === 'open' ? abortedStatus.aborted : false, true)
    await tx.rollbackTo!('sp1', signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false })
    assert.deepEqual(pgRowsOf(await pgExec(session, "SELECT to_regclass('dc_s3.tx_sp') IS NULL AS gone")).rows[0], [{ kind: 'bool', value: true }], 'the table created after the savepoint is gone')
    assert.deepEqual(await tx.commit(signal), { commandTag: 'COMMIT' })
    await assert.rejects(() => tx.savepoint!('bad name', signal), (error: unknown) => (error as DriverError).driverCode === 'DC_SAVEPOINT_NAME')
    // An unknown savepoint aborts the block like any other statement failure.
    await tx.begin(signal)
    assert.equal((await pgFailure(runtime, tx.rollbackTo!('never_was', signal))).sqlState, '3B001')
    const stillAbortedStatus = await tx.status()
    assert.equal(stillAbortedStatus.state, 'open')
    assert.equal(stillAbortedStatus.state === 'open' ? stillAbortedStatus.aborted : false, true)
    assert.deepEqual(await tx.commit(signal), { commandTag: 'ROLLBACK' })

    // Isolation levels and read-only begin are the server's words.
    for (const [level, expected] of [['read-committed', 'read committed'], ['repeatable-read', 'repeatable read'], ['serializable', 'serializable']] as const) {
      await tx.begin(signal, { isolation: level })
      const isolation = await tx.status()
      assert.equal(isolation.state, 'open')
      assert.equal(isolation.state === 'open' ? isolation.isolation : undefined, level)
      assert.equal((pgRowsOf(await pgExec(session, 'SHOW transaction_isolation')).rows[0]![0] as { value: string }).value, expected)
      await tx.rollback(signal)
    }
    await tx.begin(signal, { readOnly: true })
    assert.equal((pgRowsOf(await pgExec(session, 'SHOW transaction_read_only')).rows[0]![0] as { value: string }).value, 'on')
    const readOnly = await pgFailure(runtime, pgExec(session, "INSERT INTO dc_s3.audit VALUES (1, 'nope')"))
    assert.equal(readOnly.kind, 'permission')
    assert.equal(readOnly.sqlState, '25006')
    await tx.rollback(signal)
    await assert.rejects(() => tx.begin(signal, { isolation: 'read-uncommitted' as never }), (error: unknown) => (error as DriverError).kind === 'unsupported')

    // Hand-written transaction statements drive the same truth.
    await pgExec(session, 'BEGIN ISOLATION LEVEL SERIALIZABLE')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false })
    await pgExec(session, 'ROLLBACK')
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
    // COMMIT with no open transaction is a warning on the server, answered with the COMMIT tag, and the warning is not carried to the next statement.
    assert.deepEqual(await tx.commit(signal), { commandTag: 'COMMIT' })
    assert.deepEqual(pgRowsOf(await pgExec(session, 'SELECT 1')).warnings, [])
    // A transaction ended and started through user SQL must not retain the previous isolation level.
    await tx.begin(signal, { isolation: 'serializable' })
    await pgExec(session, 'COMMIT')
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'committed' })
    await pgExec(session, 'BEGIN')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false }, 'manual BEGIN has no locally recorded isolation (not stale serializable)')
    await tx.rollback(signal)
  } finally {
    await session.close().catch(() => undefined)
  }
})

pg17Test('server notices (RAISE NOTICE / WARNING in functions and DO blocks) become the statement\'s warnings', async () => {
  const { session } = await pg17Setup()
  try {
    const fromFunction = pgRowsOf(await pgExec(session, 'SELECT dc_s3.noisy()'))
    assert.deepEqual(fromFunction.warnings, [
      { level: 'notice', message: 'from the function', code: '00000', sqlState: '00000' },
      { level: 'warning', message: 'be careful', code: '01000', sqlState: '01000' },
    ])
    assert.deepEqual(fromFunction.commandTag, 'SELECT 1')
    const status = pgStatusOf(await pgExec(session, "DO $$ BEGIN RAISE NOTICE 'a;b'; RAISE INFO 'info'; END $$"))
    assert.equal(status.commandTag, 'DO')
    assert.ok(status.warnings.some((warning) => warning.level === 'notice' && warning.message === 'a;b'))
    assert.ok(status.warnings.some((warning) => warning.level === 'info' && warning.message === 'info'), 'INFO / LOG / DEBUG map to info')
    // A trigger's notice belongs to the INSERT that fired it.
    const inserted = pgRowsOf(await pgExec(session, "INSERT INTO dc_s3.people (name) VALUES ('notified') RETURNING id"))
    assert.equal(inserted.commandTag, 'INSERT 0 1')
    assert.ok(inserted.warnings.some((warning) => warning.level === 'notice' && /^logged \d+$/.test(warning.message)))
    // The next statement starts clean.
    assert.deepEqual(pgRowsOf(await pgExec(session, 'SELECT 1')).warnings, [])
    // A notice raised by a paged statement arrives on the page being read.
    const page = pgRowsOf(await pgExec(session, 'SELECT g, dc_s3.noisy() FROM generate_series(1, 3) AS g', { maxRows: 1, continuable: true }))
    assert.equal(page.hasMore, true)
    assert.ok(page.warnings.some((warning) => warning.message === 'from the function'))
    const chunk = await session.facets.continuation!.fetch({ maxRows: 5, fetchSize: 5, signal: new AbortController().signal })
    assert.equal(chunk.hasMore, false)
    assert.ok((chunk.warnings ?? []).some((warning) => warning.message === 'from the function'), 'later pages carry their own notices')
  } finally {
    await session.close().catch(() => undefined)
  }
})

pg17Test('WITH … SELECT and DML … RETURNING continue through one portal; completed statements report the verbatim command tag', async () => {
  const { session } = await pg17Setup()
  try {
    const withPage = pgRowsOf(await pgExec(session, 'WITH x AS (SELECT g FROM generate_series(1, 5) AS g) SELECT g FROM x', { maxRows: 2, continuable: true }))
    assert.equal(withPage.rows.length, 2)
    assert.equal(withPage.hasMore, true)
    assert.equal(withPage.commandTag, 'SELECT', 'a suspended portal has no tag yet: the primary keyword stands in')
    const more = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: new AbortController().signal })
    assert.deepEqual(more.rows.map((row) => (row[0] as { value: number }).value), [3, 4])
    assert.equal(more.hasMore, true)
    const last = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: new AbortController().signal })
    assert.deepEqual(last.rows.map((row) => (row[0] as { value: number }).value), [5])
    assert.equal(last.hasMore, false)
    await session.facets.continuation!.close()
    // A WITH … SELECT that fits in one page is complete: the server's own tag.
    const fits = pgRowsOf(await pgExec(session, 'WITH x AS (SELECT g FROM generate_series(1, 3) AS g) SELECT g FROM x'))
    assert.equal(fits.commandTag, 'SELECT 3')

    // INSERT … RETURNING: a rows result whose tag carries the row count; the write completes before the first row.
    await pgExec(session, 'CREATE TABLE dc_s3.ret (id integer)')
    const inserted = pgRowsOf(await pgExec(session, 'INSERT INTO dc_s3.ret SELECT g FROM generate_series(1, 3) AS g RETURNING id'))
    assert.equal(inserted.commandTag, 'INSERT 0 3')
    assert.equal(inserted.rows.length, 3)
    assert.equal(inserted.hasMore, false)
    assert.equal('affectedRows' in inserted, false, 'a v3 result is rows or status; the count lives in the tag')
    await pgExec(session, 'TRUNCATE dc_s3.ret')
    const cut = pgRowsOf(await pgExec(session, 'INSERT INTO dc_s3.ret SELECT g FROM generate_series(1, 3) AS g RETURNING id', { maxRows: 1, continuable: false }))
    assert.equal(cut.rows.length, 1)
    assert.equal(cut.hasMore, true)
    assert.equal(cut.commandTag, 'INSERT')
    assert.equal((pgRowsOf(await pgExec(session, 'SELECT count(*) FROM dc_s3.ret')).rows[0]![0] as { value: string }).value, '3', 'the statement ran to completion on the server')
    const updated = pgRowsOf(await pgExec(session, 'UPDATE dc_s3.ret SET id = id + 10 WHERE id <= 2 RETURNING id'))
    assert.equal(updated.commandTag, 'UPDATE 2')
    const deleted = pgRowsOf(await pgExec(session, 'DELETE FROM dc_s3.ret RETURNING id'))
    assert.equal(deleted.commandTag, 'DELETE 3')
    // DML without RETURNING stays a status result with the verbatim tag.
    const status = pgStatusOf(await pgExec(session, "INSERT INTO dc_s3.audit VALUES (99, 'plain')"))
    assert.equal(status.commandTag, 'INSERT 0 1')
    assert.equal(status.affectedRows, 1)
    const created = pgStatusOf(await pgExec(session, 'CREATE TABLE dc_s3.plain (id integer)'))
    assert.equal(created.commandTag, 'CREATE TABLE')
  } finally {
    await session.close().catch(() => undefined)
  }
})

pg17Test('time precision, IEEE specials, raw JSON and user types survive the wire', async () => {
  const { session } = await pg17Setup()
  try {
    // timestamptz text is rendered in the session's zone: pin it, so the expected offset does not depend on the server's TimeZone.
    await pgExec(session, "SET TimeZone = 'UTC'")
    const times = pgRowsOf(await pgExec(session, "SELECT '2024-01-02 03:04:05.123456'::timestamp AS ts, '2024-01-02 03:04:05.123456+08'::timestamptz AS tstz, "
      + "'01:02:03.456789'::time AS t, '1 day 02:03:04'::interval AS i, '2024-02-29'::date AS d"))
    assert.deepEqual(times.rows[0], [
      { kind: 'temporal', subtype: 'timestamp', value: '2024-01-02 03:04:05.123456' },
      { kind: 'temporal', subtype: 'timestamptz', value: '2024-01-01 19:04:05.123456+00:00' },
      { kind: 'temporal', subtype: 'time', value: '01:02:03.456789' },
      { kind: 'temporal', subtype: 'interval', value: '1 day 02:03:04' },
      { kind: 'temporal', subtype: 'date', value: '2024-02-29' },
    ])
    const floats = pgRowsOf(await pgExec(session, "SELECT 'NaN'::float8 AS nan, 'Infinity'::float4 AS inf, '-Infinity'::float8 AS ninf, 1.5::float8 AS finite"))
    assert.deepEqual(floats.rows[0], [{ kind: 'float-special', value: 'NaN' }, { kind: 'float-special', value: 'Infinity' }, { kind: 'float-special', value: '-Infinity' }, { kind: 'number', value: 1.5 }])
    const json = pgRowsOf(await pgExec(session, `SELECT '{"big": 12345678901234567890,  "n": 1.50}'::jsonb AS jb, '{"big": 12345678901234567890,  "n": 1.50}'::json AS j`))
    assert.deepEqual(json.rows[0], [
      { kind: 'json', raw: '{"n": 1.50, "big": 12345678901234567890}' },
      { kind: 'json', raw: '{"big": 12345678901234567890,  "n": 1.50}' },
    ], 'the server text is never re-serialised: jsonb is the server\'s own normalised text, json keeps the spacing, and a big integer stays exact in both')
    // Bound JSON keeps its raw text too (a json column stores the text as sent; jsonb would normalise it server-side).
    const bound = pgRowsOf(await pgExec(session, 'SELECT $1::json AS jb', { params: [{ kind: 'json', raw: '{ "k": 12345678901234567890 }' }] }))
    assert.deepEqual(bound.rows[0], [{ kind: 'json', raw: '{ "k": 12345678901234567890 }' }])
    const specials = pgRowsOf(await pgExec(session, 'SELECT $1::float8 AS nan, $2::float8 AS inf', { params: [{ kind: 'float-special', value: 'NaN' }, { kind: 'float-special', value: 'Infinity' }] }))
    assert.deepEqual(specials.rows[0], [{ kind: 'float-special', value: 'NaN' }, { kind: 'float-special', value: 'Infinity' }])

    // User types: enum / domain / money / point → text; composite / range → opaque with a reason; arrays of them follow their element.
    const typed = pgRowsOf(await pgExec(session, "SELECT 'ok'::dc_s3.mood AS mood, '5'::dc_s3.pos AS pos, '1234.5678'::money AS money, '(1,2)'::point AS point, "
      + "ROW(1, 'x')::dc_s3.pair AS pair, '[1,2)'::dc_s3.floatrange AS rng, ARRAY['ok', 'sad']::dc_s3.mood[] AS moods, gen_random_uuid() AS uuid, inet '10.0.0.1' AS inet"))
    assert.deepEqual(typed.columns.map((column) => [column.name, column.nativeType, column.logicalType]), [
      ['mood', 'mood', 'text'], ['pos', 'int4', 'integer'], ['money', 'money', 'text'], ['point', 'point', 'text'], ['pair', 'pair', 'unknown'],
      ['rng', 'floatrange', 'unknown'], ['moods', '_mood', 'array'], ['uuid', 'uuid', 'text'], ['inet', 'inet', 'text'],
    ])
    assert.deepEqual(typed.rows[0]!.slice(0, 7), [
      { kind: 'text', value: 'ok' }, { kind: 'number', value: 5 }, { kind: 'text', value: '$1,234.57' }, { kind: 'text', value: '(1,2)' },
      { kind: 'opaque', typeName: 'pair', display: '(1,x)', reason: 'unsupported-type' }, { kind: 'opaque', typeName: 'floatrange', display: '[1,2)', reason: 'unsupported-type' },
      { kind: 'array', elementType: 'mood', value: [{ kind: 'text', value: 'ok' }, { kind: 'text', value: 'sad' }] },
    ])
    assert.equal(typed.rows[0]![7]!.kind, 'text')
    // Column metadata: typmod numbers and the table column a result column comes from.
    await pgExec(session, "INSERT INTO dc_s3.people (name, balance, mood, amount) VALUES ('ann', 12.34, 'ok', 7)")
    const people = pgRowsOf(await pgExec(session, 'SELECT id, name, balance, mood, amount, id + 1 AS nxt FROM dc_s3.people ORDER BY id LIMIT 1'))
    assert.deepEqual(people.columns.map((column) => [column.name, column.precision, column.scale, column.length]), [
      ['id', undefined, undefined, undefined], ['name', undefined, undefined, 50], ['balance', 10, 2, undefined], ['mood', undefined, undefined, undefined], ['amount', undefined, undefined, undefined], ['nxt', undefined, undefined, undefined],
    ])
    assert.deepEqual(people.columns[1]!.source, { namespace: 'dc_s3', table: 'people', column: 'name' })
    assert.equal(people.columns[5]!.source, undefined, 'an expression column has no table source')
    assert.deepEqual(people.rows[0]!.slice(1, 4), [{ kind: 'text', value: 'ann' }, { kind: 'decimal', value: '12.34', scale: 2 }, { kind: 'text', value: 'ok' }])
    // int8 stays exact.
    const big = pgRowsOf(await pgExec(session, 'SELECT 9007199254740993::bigint AS big'))
    assert.deepEqual(big.rows[0], [{ kind: 'int64', value: '9007199254740993' }])
  } finally {
    await session.close().catch(() => undefined)
  }
})

pg17Test('error classification matrix: 22P02, 23505, 42P01, 42501, 40001, 57014, 25P02, 0A000, 28P01', async () => {
  const { runtime, session } = await pg17Setup()
  const others: PgSession[] = []
  try {
    const expect = async (sql: string, kind: DriverError['kind'], sqlState: string, check?: (error: DriverError) => void): Promise<DriverError> => {
      const error = await pgFailure(runtime, pgExec(session, sql))
      assert.equal(error.kind, kind, `${sql} → ${error.kind} (${error.driverCode}): ${error.message}`)
      assert.equal(error.sqlState, sqlState, sql)
      assert.equal(error.driverCode, sqlState, sql)
      assert.equal(error.retryable, kind === 'transient' || kind === 'timeout', `${sql}: retryable`)
      check?.(error)
      return error
    }
    await expect("SELECT 'abc'::integer", 'data', '22P02')
    await expect('SELECT 1/0', 'data', '22012')
    await expect('SELECT * FROM dc_s3.nope', 'not-found', '42P01', (error) => assert.equal(error.details?.position, 15))
    await expect('SELECT nope FROM dc_s3.people', 'not-found', '42703')
    await expect('SELECT DISTINCT 1 FOR UPDATE', 'unsupported', '0A000')
    await expect('SELEC 1', 'syntax', '42601', (error) => assert.equal(error.details?.position, 1))
    await expect("INSERT INTO dc_s3.people (name) VALUES ('dup'), ('dup')", 'constraint', '23505', (error) => {
      assert.equal(error.details?.constraint, 'people_name_uniq')
      assert.equal(error.details?.table, 'people')
    })
    await expect("INSERT INTO dc_s3.people (name, balance) VALUES ('neg', -1)", 'constraint', '23514', (error) => assert.equal(error.details?.constraint, 'people_balance_check'))
    await expect("INSERT INTO dc_s3.child VALUES (99999)", 'constraint', '23503', (error) => assert.equal(error.details?.constraint, 'child_pid_fkey'))
    // 25P02: a statement inside an aborted block.
    await session.facets.transaction!.begin(new AbortController().signal)
    await expect('SELECT 1/0', 'data', '22012')
    await expect('SELECT 1', 'data', '25P02')
    await session.facets.transaction!.rollback(new AbortController().signal)
    assert.deepEqual(await session.facets.transaction!.status(), { state: 'ended', disposition: 'rolled-back' }, 'the session is intact after every statement-level failure')

    // 42501: a role without privileges on the table (the connection itself is a superuser in the container).
    await pgExec(session, 'SET ROLE dc_s3_limited')
    await expect('SELECT * FROM dc_s3.private', 'permission', '42501')
    assert.equal(pgRowsOf(await pgExec(session, 'SELECT count(*) FROM dc_s3.people')).rows.length, 1, 'granted reads still work under the role')
    await pgExec(session, 'RESET ROLE')

    // 40001: a repeatable-read snapshot that another session invalidated.
    const other = await runtime.connect(pg17Request())
    others.push(other)
    const tx = session.facets.transaction!
    await tx.begin(new AbortController().signal, { isolation: 'repeatable-read' })
    await pgExec(session, 'SELECT balance FROM dc_s3.acct WHERE id = 1')
    await pgExec(other, 'UPDATE dc_s3.acct SET balance = balance + 1 WHERE id = 1')
    await expect('UPDATE dc_s3.acct SET balance = balance + 10 WHERE id = 1', 'transient', '40001')
    await tx.rollback(new AbortController().signal)

    // 57014 as a timeout: the server's statement_timeout, and as a cancel: pg_cancel_backend from the admin session.
    await pgExec(session, 'SET statement_timeout = 200')
    const timeout = await pgFailure(runtime, pgExec(session, 'SELECT pg_sleep(5)'))
    assert.equal(timeout.kind, 'timeout')
    assert.equal(timeout.sqlState, '57014')
    assert.equal(timeout.retryable, true)
    await pgExec(session, 'SET statement_timeout = 0')
    const sleeper = await runtime.connect(pg17Request())
    others.push(sleeper)
    const sleeping = pgExec(sleeper, 'SELECT pg_sleep(10)')
    await new Promise((resolve) => setTimeout(resolve, 300))
    const sessions = await session.facets.sessions!.list(new AbortController().signal)
    const sleepingRow = sessions.find((row) => row.self !== true && row.state === 'active' && row.statement === 'SELECT pg_sleep(10)')
    assert.ok(sleepingRow !== undefined, 'the sleeper is listed')
    await session.facets.sessions!.kill(sleepingRow.id, { mode: 'cancel' }, new AbortController().signal)
    const cancelled = await pgFailure(runtime, sleeping)
    assert.equal(cancelled.kind, 'cancelled')
    assert.equal(cancelled.sqlState, '57014')
    assert.equal(cancelled.retryable, false)
    assert.equal(pgRowsOf(await pgExec(sleeper, 'SELECT 1')).rows.length, 1, 'a cancelled statement leaves the session usable')

    // 28P01: a wrong password is refused as auth, never as disconnect.
    const wrong = await runtime.connect(pg17Request(PG17_URL!, { secrets: { password: 'definitely-wrong' } })).then(() => undefined, (error: unknown) => runtime.classifyError(error))
    assert.equal(wrong?.kind, 'auth')
    assert.equal(wrong?.sqlState, '28P01')
    assert.equal(wrong?.retryable, false)
  } finally {
    for (const other of others) await other.close().catch(() => undefined)
    await session.close().catch(() => undefined)
  }
})

pg17Test('session administration: cancel and terminate modes, wait events, blockers and the self guard', async () => {
  const { runtime, session } = await pg17Setup()
  const others: PgSession[] = []
  try {
    const signal = new AbortController().signal
    const sessions = session.facets.sessions!
    const selfRow = (await sessions.list(signal)).find((row) => row.self === true)
    assert.ok(selfRow !== undefined, 'the workbench session is listed and marked as self')
    await assert.rejects(() => sessions.kill(selfRow!.id, { mode: 'cancel' }, signal), (error: unknown) => (error as DriverError).driverCode === 'DC_SELF_KILL')
    await assert.rejects(() => sessions.kill(selfRow!.id, { mode: 'terminate' }, signal), (error: unknown) => (error as DriverError).driverCode === 'DC_SELF_KILL')

    // terminate: the other session's statement fails with the server's shutdown error and the session is unusable.
    const victim = await runtime.connect(pg17Request())
    others.push(victim)
    const victimPending = pgExec(victim, 'SELECT pg_sleep(10)')
    await new Promise((resolve) => setTimeout(resolve, 300))
    const victimRow = (await sessions.list(signal)).find((row) => row.self !== true && row.state === 'active' && row.statement === 'SELECT pg_sleep(10)')
    assert.ok(victimRow !== undefined)
    assert.ok(typeof victimRow.waitEvent === 'string' && victimRow.waitEvent.startsWith('Timeout:'), `a sleeping backend waits on its timer: ${String(victimRow.waitEvent)}`)
    assert.equal(victimRow.blockedBy, undefined)
    await sessions.kill(victimRow.id, { mode: 'terminate' }, signal)
    const terminated = await pgFailure(runtime, victimPending)
    assert.equal(terminated.kind, 'disconnect')
    assert.equal(terminated.sqlState, '57P01')
    await assert.rejects(() => pgExec(victim, 'SELECT 1'))
    // A pid that is gone answers false: not-found.
    await assert.rejects(() => sessions.kill(victimRow.id, { mode: 'cancel' }, signal), (error: unknown) => (error as DriverError).kind === 'not-found')

    // Blockers: a locker session holds a row lock; the waiter's listing names the blocker.
    const locker = await runtime.connect(pg17Request())
    const waiter = await runtime.connect(pg17Request())
    others.push(locker, waiter)
    await locker.facets.transaction!.begin(signal)
    await pgExec(locker, 'UPDATE dc_s3.acct SET balance = balance WHERE id = 1')
    const blocked = pgExec(waiter, 'UPDATE dc_s3.acct SET balance = balance + 1 WHERE id = 1')
    await new Promise((resolve) => setTimeout(resolve, 400))
    const waitingRow = (await sessions.list(signal)).find((row) => row.state === 'active' && row.waitEvent?.startsWith('Lock:'))
    assert.ok(waitingRow !== undefined, `a lock waiter is listed with a Lock wait event: ${JSON.stringify((await sessions.list(signal)).map((row) => [row.state, row.waitEvent]))}`)
    assert.deepEqual(waitingRow.blockedBy, [String((await locker.facets.sessions!.list(signal)).find((row) => row.self === true)!.id)])
    await locker.facets.transaction!.rollback(signal)
    await blocked
    await waiter.close().catch(() => undefined)
    await locker.close().catch(() => undefined)
  } finally {
    for (const other of others) await other.close().catch(() => undefined)
    await session.close().catch(() => undefined)
  }
})

pg17Test('catalog: triggers, sequences, types, partitions and inherited tables are listed; describe gives checks, triggers, FK actions, comments and defaults', async () => {
  const { session } = await pg17Setup()
  try {
    const signal = new AbortController().signal
    const catalog = session.facets.catalog!
    const namespaces = await catalog.namespaces(signal)
    assert.equal(namespaces.find((namespace) => namespace.path[0] === PG_SCHEMA)?.isDefault, true, 'the connection schema is the default namespace')
    const objects = await catalog.objects([PG_SCHEMA], {}, signal)
    const byName = new Map(objects.map((object) => [object.name, object]))
    assert.equal(byName.get('people')?.kind, 'table')
    assert.equal(byName.get('people')?.comment, 'people table')
    assert.equal(byName.get('people_id_seq')?.kind, 'sequence')
    assert.deepEqual((byName.get('people_id_seq')?.details as { ownedBy?: string }).ownedBy, 'people.id')
    assert.equal(byName.get('people_log')?.kind, 'trigger')
    assert.deepEqual(byName.get('people_log')?.details, { table: 'people', timing: 'AFTER', event: 'INSERT', enabled: 'origin', function: 'log_people' })
    assert.equal(byName.get('mood')?.kind, 'type')
    assert.equal(byName.get('pos')?.kind, 'type')
    assert.equal(byName.get('pair')?.kind, 'type')
    assert.equal(byName.get('events')?.kind, 'table')
    assert.deepEqual((byName.get('events')?.details as { partition?: unknown }).partition, { strategy: 'RANGE', key: 'created_at' })
    assert.deepEqual(byName.get('events_2024')?.details, { isInherited: true, parent: 'events' })
    assert.deepEqual((await catalog.objects([PG_SCHEMA], { kinds: ['sequence', 'trigger'] }, signal)).map((object) => object.name).sort(), ['people_id_seq', 'people_log'])
    assert.deepEqual(await catalog.objects([PG_SCHEMA], { kinds: ['view'] }, signal), [])
    const multirange = (await catalog.objects([PG_SCHEMA], { kinds: ['type'] }, signal))
      .find((object) => (object.details as { type?: string } | undefined)?.type === 'multirange')
    assert.ok(multirange !== undefined, 'PG14+ multirange types are listed as types')
    assert.match(await catalog.ddl!({ namespace: [PG_SCHEMA], name: multirange!.name }, signal), /^CREATE TYPE "dc_s3"\."floatrange" AS RANGE \(subtype = double precision/)

    const described = await catalog.describe({ namespace: [PG_SCHEMA], name: 'people' }, signal)
    const columns = new Map(described.columns.map((column) => [column.name, column]))
    assert.equal(described.kind, 'table')
    assert.equal(described.comment, 'people table')
    assert.deepEqual(columns.get('id'), {
      name: 'id', ordinal: 1, nativeType: 'integer', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: true,
    })
    assert.equal(columns.get('name')?.comment, 'full name')
    assert.equal(columns.get('name')?.length, 50)
    assert.equal(columns.get('name')?.nullable, false)
    assert.equal(columns.get('balance')?.defaultValue, '0')
    assert.equal(columns.get('balance')?.precision, 10)
    assert.equal(columns.get('balance')?.scale, 2)
    assert.equal(columns.get('mood')?.logicalType, 'text')
    assert.equal(columns.get('amount')?.nativeType, 'pos')
    assert.equal(columns.get('amount')?.logicalType, 'integer', 'a domain takes its base type')
    assert.deepEqual(described.checkConstraints, [{ name: 'people_balance_check', expression: 'CHECK (balance >= 0::numeric)' }], 'pg_get_constraintdef spells the cast')
    assert.deepEqual(described.triggers, [{ name: 'people_log', timing: 'AFTER', event: 'INSERT' }])
    assert.deepEqual(described.foreignKeys, [], 'people references nothing')
    const child = await catalog.describe({ namespace: [PG_SCHEMA], name: 'child' }, signal)
    assert.deepEqual(child.foreignKeys, [{
      name: 'child_pid_fkey', columns: ['pid'], references: { namespace: [PG_SCHEMA], table: 'people', columns: ['id'] }, onDelete: 'CASCADE', onUpdate: 'SET NULL',
    }])
    assert.deepEqual(described.indexes.find((index) => index.name === 'people_name_desc')?.columns, [{ name: 'name', position: 1, direction: 'desc' }])
    assert.deepEqual(described.indexes.find((index) => index.kind === 'primary')?.columns, [{ name: 'id', position: 1, direction: 'asc' }])
    assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
    assert.deepEqual((await catalog.describe({ namespace: [PG_SCHEMA], name: 'events' }, signal)).partition, { strategy: 'RANGE', key: 'created_at' })
    const partitionChild = await catalog.describe({ namespace: [PG_SCHEMA], name: 'events_2024' }, signal)
    assert.equal(partitionChild.partition, undefined)
    assert.equal(partitionChild.ref.kind, 'table')

    // Routines carry identity signatures; routineSource resolves name(signature) and refuses ambiguity.
    const routines = await catalog.routines!([PG_SCHEMA], {}, signal)
    assert.deepEqual(routines.filter((routine) => routine.name === 'add').map((routine) => [routine.kind, routine.signature]), [['function', 'a integer, b integer'], ['function', 'a text, b text']])
    assert.equal(routines.find((routine) => routine.name === 'noop')?.kind, 'procedure')
    const source = await catalog.routineSource!({ namespace: [PG_SCHEMA], name: 'add(integer, integer)' }, signal)
    assert.equal(source.ref.name, 'add(a integer, b integer)')
    assert.match(source.source, /CREATE OR REPLACE FUNCTION dc_s3\.add\(a integer, b integer\)/)
    assert.equal((await catalog.routineSource!({ namespace: [PG_SCHEMA], name: 'noop' }, signal)).ref.kind, 'procedure')
    await assert.rejects(() => catalog.routineSource!({ namespace: [PG_SCHEMA], name: 'add' }, signal), (error: unknown) =>
      (error as DriverError).kind === 'not-found' && /Candidates: add\(a integer, b integer\), add\(a text, b text\)\./.test((error as DriverError).message))
    await assert.rejects(() => catalog.routineSource!({ namespace: [PG_SCHEMA], name: 'ghost' }, signal), (error: unknown) => (error as DriverError).kind === 'not-found')

    // DDL: the server's text for triggers, reconstructed text for sequences and types, the table's columns for tables.
    assert.match(await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'people_log' }, signal), /^CREATE TRIGGER people_log AFTER INSERT ON people FOR EACH ROW EXECUTE FUNCTION log_people\(\);\n$/)
    assert.match(await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'people_id_seq' }, signal), /^CREATE SEQUENCE "dc_s3"\."people_id_seq" AS integer INCREMENT BY 1 START WITH 1 .*NO CYCLE;\n$/)
    assert.equal(await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'mood' }, signal), 'CREATE TYPE "dc_s3"."mood" AS ENUM (\'sad\', \'ok\');\n')
    assert.match(await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'pos' }, signal), /^CREATE DOMAIN "dc_s3"\."pos" AS integer CONSTRAINT "pos_check" CHECK \(VALUE > 0\);\n$/)
    assert.equal(await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'pair' }, signal), 'CREATE TYPE "dc_s3"."pair" AS ("a" integer, "b" text);\n')
    assert.match(await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'floatrange' }, signal), /^CREATE TYPE "dc_s3"\."floatrange" AS RANGE \(subtype = double precision/)
    const tableDdl = await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'people' }, signal)
    assert.match(tableDdl, /^CREATE TABLE "dc_s3"\."people" \(/)
    assert.ok(tableDdl.includes('"id" integer GENERATED BY DEFAULT AS IDENTITY NOT NULL'))
    assert.ok(tableDdl.includes('"balance" numeric(10,2) DEFAULT 0 NOT NULL'))
    assert.ok(tableDdl.includes('PRIMARY KEY ("id")'))
    assert.ok(tableDdl.includes('UNIQUE (name)'), 'non-primary constraints are part of the table DDL')
    assert.ok(tableDdl.includes('CHECK (balance >= 0::numeric)'))
    assert.match(tableDdl, /CREATE INDEX people_name_desc ON /)
    const eventsDdl = await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'events' }, signal)
    assert.match(eventsDdl, /PARTITION BY RANGE \(created_at\)/)
    const partitionDdl = await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'events_2024' }, signal)
    assert.match(partitionDdl, /^CREATE TABLE "dc_s3"\."events_2024" PARTITION OF "dc_s3"\."events" FOR VALUES FROM \('2024-01-01'\) TO \('2025-01-01'\);\n$/)
    await assert.rejects(() => catalog.ddl!({ namespace: [PG_SCHEMA], name: 'people', kind: 'trigger' }, signal),
      (error: unknown) => (error as DriverError).kind === 'not-found', 'an explicit kind is not shadowed by the table of the same name')
    await assert.rejects(() => catalog.ddl!({ namespace: [PG_SCHEMA], name: 'ghost' }, signal), (error: unknown) => (error as DriverError).kind === 'not-found')
    const hits = await catalog.search!('people', [PG_SCHEMA], 20, {}, signal)
    assert.deepEqual(hits.map((hit) => hit.kind).sort(), ['sequence', 'table', 'trigger'])
    assert.deepEqual((await catalog.search!('people', [PG_SCHEMA], 2, { kinds: ['trigger'] }, signal)).map((hit) => hit.name), ['people_log'],
      'the kind filter runs before LIMIT; the trigger is not cut off by the two preceding matches')
    // A foreign table lists as foreign-table when the server allows creating one.
    await pgExec(session, 'CREATE EXTENSION IF NOT EXISTS postgres_fdw')
    await pgExec(session, "CREATE SERVER dc_s3_srv FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'localhost', port '5433', dbname 'postgres')")
    await pgExec(session, "CREATE USER MAPPING FOR CURRENT_USER SERVER dc_s3_srv OPTIONS (user 'postgres', password 'postgres')")
    await pgExec(session, 'CREATE FOREIGN TABLE dc_s3.remote (id integer) SERVER dc_s3_srv OPTIONS (table_name \'dc_s3.acct\')')
    const remote = (await catalog.objects([PG_SCHEMA], { kinds: ['foreign-table'] }, signal)).find((object) => object.name === 'remote')
    assert.ok(remote !== undefined)
    assert.equal((remote.details as { server?: string }).server, 'dc_s3_srv')
    assert.equal((await catalog.describe({ namespace: [PG_SCHEMA], name: 'remote' }, signal)).kind, 'foreign-table')
    const remoteDdl = await catalog.ddl!({ namespace: [PG_SCHEMA], name: 'remote' }, signal)
    assert.match(remoteDdl, /^CREATE FOREIGN TABLE "dc_s3"\."remote" \(/)
    assert.match(remoteDdl, / SERVER "dc_s3_srv" OPTIONS \("table_name" 'dc_s3\.acct'\)/)
  } finally {
    await session.close().catch(() => undefined)
  }
})

pg17Test('maxCellBytes truncates UTF-8 text/bytes on the first page and fetch; suspended portals resolve enum types to text', async () => {
  const { session } = await pg17Setup()
  try {
    const signal = new AbortController().signal
    const cut = pgRowsOf(await pgExec(session, "SELECT repeat('é', 5) AS t, decode('c3a9c3a9', 'hex') AS b", { maxCellBytes: 3 }))
    assert.deepEqual(cut.rows[0]![0], { kind: 'text', value: 'é', truncated: true }, '10 UTF-8 bytes cut at 3 leaves the first complete code point (2 bytes)')
    assert.deepEqual(cut.rows[0]![1], {
      kind: 'bytes', base64: Buffer.from([0xc3, 0xa9, 0xc3]).toString('base64'), length: 3, truncated: true,
    })

    const paged = pgRowsOf(await pgExec(session, "SELECT repeat('a', 8) AS t FROM generate_series(1, 3) AS g ORDER BY g",
      { maxRows: 1, maxCellBytes: 3, continuable: true }))
    assert.deepEqual(paged.rows[0]![0], { kind: 'text', value: 'aaa', truncated: true })
    assert.equal(paged.hasMore, true)
    const chunk = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, maxCellBytes: 2, signal })
    assert.equal(chunk.rows.length, 2)
    for (const row of chunk.rows) assert.deepEqual(row[0], { kind: 'text', value: 'aa', truncated: true })
    assert.equal(chunk.hasMore, false)
    assert.deepEqual(chunk.warnings, [], 'RowsChunk.warnings is always present')

    const enumPage = pgRowsOf(await pgExec(session, "SELECT g, 'ok'::dc_s3.mood AS m FROM generate_series(1, 3) AS g ORDER BY g",
      { maxRows: 1, continuable: true }))
    assert.equal(enumPage.hasMore, true)
    assert.equal(enumPage.columns[1]!.nativeType, 'mood', 'the suspended portal must not freeze the enum as oid:<n>')
    assert.equal(enumPage.columns[1]!.logicalType, 'text')
    assert.deepEqual(enumPage.rows[0]![1], { kind: 'text', value: 'ok' })
    const enumRest = await session.facets.continuation!.fetch({ maxRows: 5, fetchSize: 5, signal })
    assert.equal(enumRest.rows.length, 2)
    for (const row of enumRest.rows) assert.deepEqual(row[1], { kind: 'text', value: 'ok' })
    assert.equal(enumRest.hasMore, false)
  } finally {
    await session.close().catch(() => undefined)
  }
})

pg17Test('the session dialect follows standard_conforming_strings and EXPLAIN accepts binds/options', async () => {
  const { session } = await pg17Setup()
  try {
    const signal = new AbortController().signal
    const value = "a\\b'c"
    await pgExec(session, 'SET standard_conforming_strings = off')
    const escaped = session.dialect.literal({ kind: 'text', value })
    assert.ok(escaped !== undefined && escaped.startsWith("E'"), 'off uses the always-backslash-escaping literal form')
    assert.deepEqual(pgRowsOf(await pgExec(session, `SELECT ${escaped} AS s`)).rows[0]![0], { kind: 'text', value })
    await pgExec(session, 'SET standard_conforming_strings = on')
    assert.equal(session.dialect.literal({ kind: 'text', value }), "'a\\b''c'")

    const planner = session.facets.planner!
    const bound = await planner.explain('SELECT $1::int AS n', { analyze: false, params: [{ kind: 'number', value: 7 }], signal })
    assert.equal(bound.format, 'json')
    assert.ok(bound.text.includes('Result'))
    const options = await planner.explain('SELECT 1', { analyze: true, verbose: true, buffers: true, costs: false, signal })
    assert.equal(options.format, 'json')
    assert.ok(options.summary !== undefined)
  } finally {
    await session.close().catch(() => undefined)
  }
})
