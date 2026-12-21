/**
 * OceanBase in Oracle mode (`oracle+oceanbase`, M4 round 13) through the Oracle adapter: node-oracledb Thin
 * mode against OBProxy (2883) or an observer (2881). Skips when the target is not reachable, so it runs only
 * where a tenant exists:
 *
 *   DC_OB_ORACLE_URL=oracle://USER%40TENANT%23CLUSTER@host:2883/service npm test
 *
 * (`%40` = `@`, `%23` = `#` of the user@tenant#cluster login; the service name is whatever the cluster is
 * configured with — OBProxy routes by the user name.) The account needs a schema of its own to create the
 * probe objects in. What this pins is the contract plus every Oracle-only read's OceanBase fallback: the
 * version gate on ob_version(), estimated plans (never ANALYZE), ALL_* metadata by owner, DDL through
 * DBMS_METADATA or SHOW CREATE, sessions from V$SESSION, the transaction flag, and cancel by break().
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { DomainError, parseVersion } from '../../src/shared/index.ts'
import { deriveRowIdentity, requireProduct } from '../../src/host/domain/index.ts'
import type { ExecuteOutcome, ResolvedConnection } from '../../src/host/ports/index.ts'
import { OracleAdapter } from '../../src/host/adapters/oracle/index.ts'

const TARGET = process.env.DC_OB_ORACLE_URL ?? 'oracle://dc%40test@127.0.0.1:2883/orcl'
const parsed = new URL(TARGET)
const signal = new AbortController().signal

function reachable(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host })
    const finish = (ok: boolean): void => { socket.destroy(); resolve(ok) }
    socket.setTimeout(1500)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

const PRODUCT = requireProduct('oracle', 'oceanbase')
const available = await reachable(Number(parsed.port || 2883), parsed.hostname)
const skip = (reason: string): string => `${reason} (${TARGET})`
const options = { skip: available ? false : skip('OceanBase (Oracle mode) not reachable'), timeout: 90_000 }

function resolved(extra: Partial<ResolvedConnection> = {}): ResolvedConnection {
  return {
    id: 'it', engine: 'oracle', flavor: 'oceanbase', product: PRODUCT,
    host: parsed.hostname, port: Number(parsed.port || 2883), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password),
    service: parsed.pathname.replace(/^\//, ''), tls: 'disabled', readOnly: false, ...extra,
  }
}

function rowsOf(outcome: ExecuteOutcome): unknown[][] {
  return [...(outcome as { rows: Iterable<unknown[]> }).rows]
}

const adapter = new OracleAdapter()
/** The schema the login owns: `USER@TENANT#CLUSTER` → USER, upper-cased as Oracle-mode identifiers are. */
const OWNER = decodeURIComponent(parsed.username).split('@')[0]!.toUpperCase()

test('OceanBase-Oracle: the Thin driver connects through the Oracle protocol; ob_version() drives the gate; estimated plans only', options, async () => {
  const connection = await adapter.connect(resolved())
  try {
    const info = await connection.serverInfo()
    assert.equal(info.product, 'OceanBase (Oracle mode)')
    assert.equal(info.flavor, 'oceanbase')
    assert.equal(info.supported, true, `version "${info.version}" against floor ${info.minimumVersion}`)
    assert.ok(parseVersion(info.version).length >= 2, `a parseable OceanBase version, got "${info.version}"`)
    assert.equal(info.stringEscapes, 'standard')
    const caps = await connection.effectiveCapabilities()
    assert.equal(caps.planner, 'estimated')
    assert.equal(caps.explainAnalyze, false)
    assert.equal(typeof caps.sessions, 'boolean')
  } finally {
    await connection.close()
  }
})

test('OceanBase-Oracle: values arrive exact — NUMBER as text, dates as session text, RAW as hex, CLOB as text; a PL/SQL block is one statement', options, async () => {
  const connection = await adapter.connect(resolved())
  const exec = (sql: string, params: readonly unknown[] = []) => connection.execute(sql, { maxRows: 10, signal, params })
  try {
    await exec('DROP TABLE dc_ob_probe PURGE').catch(() => undefined)
    await exec('CREATE TABLE dc_ob_probe (id NUMBER(10) PRIMARY KEY, big NUMBER(20), at DATE, ts TIMESTAMP(6), raw_data RAW(16), doc CLOB, note VARCHAR2(50))')
    const inserted = await exec('INSERT INTO dc_ob_probe (id, big, at, ts, raw_data, doc, note) VALUES (:1, :2, TO_DATE(:3, \'YYYY-MM-DD\'), TO_TIMESTAMP(:4, \'YYYY-MM-DD HH24:MI:SS.FF\'), :5, :6, :7)', [
      1, '9007199254740993', '2026-12-21', '2026-12-21 12:34:56.789', Buffer.from([0, 255]), 'a clob text', null,
    ])
    assert.equal(inserted.kind, 'status')
    const outcome = await exec('SELECT id, big, at, ts, raw_data, doc, note FROM dc_ob_probe')
    assert.equal(outcome.kind, 'rows')
    if (outcome.kind !== 'rows') return
    assert.deepEqual(outcome.columns.map((column) => `${column.name}:${column.type}`), ['ID:NUMBER', 'BIG:NUMBER', 'AT:DATE', 'TS:TIMESTAMP', 'RAW_DATA:RAW', 'DOC:CLOB', 'NOTE:VARCHAR2'])
    const [id, big, at, ts, raw, doc, note] = rowsOf(outcome)[0]!
    assert.equal(big, '9007199254740993', 'NUMBER beyond 2^53 as text')
    assert.match(String(at), /^2026-12-21 00:00:00/, `DATE as session text, got ${String(at)}`)
    assert.match(String(ts), /^2026-12-21 12:34:56(\.789)?/, `TIMESTAMP as session text, got ${String(ts)}`)
    assert.equal(raw, 'hex:00ff')
    assert.equal(doc, 'a clob text')
    assert.equal(note, null)
    void id
    const block = await exec('BEGIN\n  NULL;\nEND;')
    assert.equal(block.kind, 'status', 'a PL/SQL block runs as one statement')
    await assert.rejects(exec('SELECT 1 FROM dual; SELECT 2 FROM dual'), (error: unknown) => (error as DomainError).code === 'database/driver', 'one execute is one statement')
  } finally {
    await exec('DROP TABLE dc_ob_probe PURGE').catch(() => undefined)
    await connection.close()
  }
})

test('OceanBase-Oracle: break() stops a long statement promptly and leaves the connection usable', options, async () => {
  const connection = await adapter.connect(resolved())
  try {
    const controller = new AbortController()
    const started = Date.now()
    const running = connection.execute('SELECT COUNT(*) AS n FROM all_objects a, all_objects b, all_objects c WHERE rownum <= 1000000000', { maxRows: 1, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 500))
    controller.abort()
    await assert.rejects(running, (error: unknown) => error instanceof DomainError && error.code === 'database/cancelled')
    const elapsed = Date.now() - started
    assert.ok(elapsed < 15_000, `break took ${elapsed}ms`)
    const again = await connection.execute('SELECT 41 + 1 AS n FROM dual', { maxRows: 1, signal })
    assert.equal(again.kind === 'rows' && rowsOf(again)[0]![0], '42', 'connection still usable')
  } finally {
    await connection.close()
  }
})

test('OceanBase-Oracle: metadata by owner — schemas, tables and views, columns with the PK, indexes, foreign keys, DDL (DBMS_METADATA or SHOW CREATE), routines and their source', options, async () => {
  const connection = await adapter.connect(resolved())
  const exec = (sql: string) => connection.execute(sql, { maxRows: 1, signal })
  try {
    for (const drop of ['DROP VIEW dc_ob_v_orders', 'DROP PROCEDURE dc_ob_touch_orders', 'DROP FUNCTION dc_ob_line_total', 'DROP TABLE dc_ob_orders', 'DROP TABLE dc_ob_customers']) await exec(drop).catch(() => undefined)
    await exec('CREATE TABLE dc_ob_customers (id NUMBER(10) NOT NULL, code VARCHAR2(20) NOT NULL, CONSTRAINT dc_ob_cust_pk PRIMARY KEY (id), CONSTRAINT dc_ob_cust_code_uk UNIQUE (code))')
    await exec('CREATE TABLE dc_ob_orders (id NUMBER(10) NOT NULL, customer_id NUMBER(10) NOT NULL, amount NUMBER(10,2), CONSTRAINT dc_ob_orders_pk PRIMARY KEY (id), CONSTRAINT dc_ob_orders_fk FOREIGN KEY (customer_id) REFERENCES dc_ob_customers (id))')
    await exec('CREATE INDEX dc_ob_orders_amount_ix ON dc_ob_orders (amount)')
    await exec('COMMENT ON TABLE dc_ob_customers IS \'Customers\'')
    await exec('CREATE VIEW dc_ob_v_orders AS SELECT id FROM dc_ob_orders')
    await exec('CREATE PROCEDURE dc_ob_touch_orders AS BEGIN UPDATE dc_ob_orders SET amount = amount; END')
    await exec('CREATE FUNCTION dc_ob_line_total(q NUMBER, p NUMBER) RETURN NUMBER DETERMINISTIC IS BEGIN RETURN q * p; END')
    try {
      const schemas = await connection.metadata!.listDatabases()
      assert.ok(schemas.some((schema) => schema.name === OWNER), 'the account\'s own schema is listed')
      assert.equal(schemas.some((schema) => schema.name === 'SYS'), false, 'system schemas stay out')
      const tables = await connection.metadata!.listTables(OWNER)
      const ours = tables.filter((table) => table.name.startsWith('DC_OB_')).map((table) => `${table.kind}:${table.name}`)
      assert.deepEqual(ours, ['table:DC_OB_CUSTOMERS', 'table:DC_OB_ORDERS', 'view:DC_OB_V_ORDERS'])
      assert.equal(tables.find((table) => table.name === 'DC_OB_CUSTOMERS')?.comment, 'Customers')
      const customers = await connection.metadata!.describeTable!({ database: OWNER, table: 'DC_OB_CUSTOMERS' })
      assert.equal(customers.kind, 'table')
      assert.deepEqual(customers.columns.map((column) => `${column.name}:${column.type}:${column.nullable ? 'null' : 'not null'}`), ['ID:NUMBER(10):not null', 'CODE:VARCHAR2(20):not null'])
      assert.equal(customers.columns[0]!.primaryKeyPosition, 1)
      assert.deepEqual(customers.indexes.map((index) => `${index.kind}:${index.columns.join(',')}`), ['primary:ID', 'unique:CODE'])
      assert.equal(deriveRowIdentity(customers), 'primary-key')
      const orders = await connection.metadata!.describeTable!({ database: OWNER, table: 'DC_OB_ORDERS' })
      assert.deepEqual(orders.foreignKeys.map((key) => `${key.columns.join(',')}→${key.referencesTable}(${key.referencedColumns.join(',')})`), ['CUSTOMER_ID→DC_OB_CUSTOMERS(ID)'])
      const ddl = await connection.metadata!.getDdl!({ database: OWNER, table: 'DC_OB_CUSTOMERS' })
      assert.match(ddl, /CREATE TABLE/i)
      assert.match(ddl, /DC_OB_CUST_CODE_UK/)
      assert.match(await connection.metadata!.getDdl!({ database: OWNER, table: 'DC_OB_V_ORDERS' }), /CREATE (OR REPLACE FORCE )?VIEW/i)
      await assert.rejects(connection.metadata!.describeTable!({ database: OWNER, table: 'DC_OB_NOPE' }), (error: unknown) => (error as DomainError).code === 'database/object-not-found')
      const routines = await connection.metadata!.listProcedures!(OWNER)
      assert.deepEqual(routines.filter((routine) => routine.name.startsWith('DC_OB_')).map((routine) => `${routine.kind}:${routine.name}`), ['function:DC_OB_LINE_TOTAL', 'procedure:DC_OB_TOUCH_ORDERS'])
      const source = await connection.metadata!.getRoutineSource!({ database: OWNER, name: 'DC_OB_TOUCH_ORDERS', kind: 'procedure' })
      assert.match(source.source, /PROCEDURE dc_ob_touch_orders/i)
      const search = connection.metadata!.searchObjects!
      assert.ok((await search('DC_OB_', { limit: 50 })).some((hit) => hit.database === OWNER && hit.name === 'DC_OB_CUSTOMERS'), 'searchObjects finds the owner\'s tables')
    } finally {
      for (const drop of ['DROP VIEW dc_ob_v_orders', 'DROP PROCEDURE dc_ob_touch_orders', 'DROP FUNCTION dc_ob_line_total', 'DROP TABLE dc_ob_orders', 'DROP TABLE dc_ob_customers']) await exec(drop).catch(() => undefined)
    }
  } finally {
    await connection.close()
  }
})

test('OceanBase-Oracle: the estimated plan comes from DBMS_XPLAN or EXPLAIN; ANALYZE is refused as version-unsupported', options, async () => {
  const connection = await adapter.connect(resolved())
  const exec = (sql: string) => connection.execute(sql, { maxRows: 1, signal })
  try {
    await exec('DROP TABLE dc_ob_plan PURGE').catch(() => undefined)
    await exec('CREATE TABLE dc_ob_plan (id NUMBER PRIMARY KEY, v VARCHAR2(10))')
    try {
      const plan = await connection.planner!.explain('SELECT * FROM dc_ob_plan WHERE id = 1', { analyze: false, signal })
      assert.equal(plan.format, 'text')
      assert.ok(plan.plan.trim().length > 0, 'a plan came back')
      await assert.rejects(connection.planner!.explain('SELECT * FROM dc_ob_plan WHERE id = 1', { analyze: true, signal }), (error: unknown) => (error as DomainError).code === 'database/version-unsupported')
    } finally {
      await exec('DROP TABLE dc_ob_plan PURGE').catch(() => undefined)
    }
  } finally {
    await connection.close()
  }
})

test('OceanBase-Oracle: sessions come from V$SESSION or say why not; the own session is never a kill target', options, async () => {
  const connection = await adapter.connect(resolved())
  try {
    const sessions = await connection.sessions!.list().then((list) => ({ ok: true as const, list }), (error: unknown) => ({ ok: false as const, error }))
    if (sessions.ok) {
      assert.ok(sessions.list.every((session) => Number.isInteger(session.id) && session.id !== 0), 'sids')
      const own = await connection.execute('SELECT SYS_CONTEXT(\'USERENV\', \'SID\') AS sid FROM dual', { maxRows: 1, signal }).then((outcome) => rowsOf(outcome)[0]![0], () => undefined)
      if (own !== undefined) {
        assert.equal(sessions.list.some((session) => String(session.id) === String(own)), false, 'the listing connection is left out')
        await assert.rejects(connection.sessions!.kill(Number(own)), (error: unknown) => (error as DomainError).code === 'database/invalid-request')
      }
    } else {
      assert.equal((sessions.error as DomainError).code, 'database/permission-denied', 'without the dictionary privilege the listing says so')
      assert.equal((await connection.effectiveCapabilities()).sessions, false)
    }
  } finally {
    await connection.close()
  }
})

test('OceanBase-Oracle: the tx facet opens, commits and rolls back with the driver\'s transaction flag', options, async () => {
  const connection = await adapter.connect(resolved())
  const tx = connection.tx!
  const exec = (sql: string) => connection.execute(sql, { maxRows: 1, signal })
  try {
    await exec('DROP TABLE dc_ob_tx PURGE').catch(() => undefined)
    assert.equal(tx.inTransaction(), false)
    await tx.begin()
    await exec('CREATE TABLE dc_ob_tx (id NUMBER)')
    await tx.commit()
    assert.equal(tx.inTransaction(), false)
    await tx.begin()
    await exec("INSERT INTO dc_ob_tx (id) VALUES (1)")
    assert.equal(tx.inTransaction(), true, 'the driver sees the transaction after a statement in it')
    await tx.rollback()
    assert.equal(tx.inTransaction(), false)
    const after = await connection.execute('SELECT COUNT(*) AS n FROM dc_ob_tx', { maxRows: 1, signal })
    assert.equal(after.kind === 'rows' && rowsOf(after)[0]![0], '0')
  } finally {
    await exec('DROP TABLE dc_ob_tx PURGE').catch(() => undefined)
    await connection.close()
  }
})
