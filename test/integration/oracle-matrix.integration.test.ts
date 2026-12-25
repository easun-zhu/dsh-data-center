/**
 * Oracle deep matrix (方案 §2 Oracle 表). Skipped with an explicit reason unless `DC_ORACLE_URL` is set:
 *   DC_ORACLE_URL=oracle://user:pass@host:port/service
 * Every object lives under the connecting user with an `S5_` prefix and is rebuilt on each run.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectRequest, DriverContribution, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, DriverError, ExecuteRequest, ObjectDescription, ResultSet, StatementOutcome } from '@dsh-data-center/driver-sdk/wire'
import { classifyOracleError } from '../../packages/driver-oracle/src/errors.ts'
import { oracleDialect } from '../../packages/driver-oracle/src/dialect.ts'
import { oracleManifest } from '../../packages/driver-oracle/src/manifest.ts'
import { splitSqlBoundaries } from '@dsh-data-center/driver-sdk/sql'

const URL_ENV = 'DC_ORACLE_URL'
const ORACLE_URL = process.env[URL_ENV]
const SKIP = ORACLE_URL === undefined || ORACLE_URL === '' ? `${URL_ENV} is not set` : false
const SIGNAL = (): AbortSignal => new AbortController().signal

type Session = Awaited<ReturnType<ProductRuntime['connect']>>
type RowsResult = Extract<ResultSet, { kind: 'rows' }>
type StatusResult = Extract<ResultSet, { kind: 'status' }>

const s5Test = (name: string, body: () => Promise<void>, timeout = 90_000): void => {
  test(`Oracle S5: ${name}`, { skip: SKIP, timeout }, body)
}

let target: { parsed: URL; runtime: ProductRuntime } | undefined

async function oracleRuntime(): Promise<{ parsed: URL; runtime: ProductRuntime }> {
  if (target !== undefined) return target
  const contribution = (await import('../../packages/driver-oracle/src/index.ts')).contribution as DriverContribution
  const parsed = new URL(ORACLE_URL!)
  target = { parsed, runtime: (await contribution.load('oracle')) as ProductRuntime }
  return target
}

function connectRequest(namespace: readonly string[] = [], extra: Partial<ConnectRequest> = {}): ConnectRequest {
  const { parsed } = target!
  const user = decodeURIComponent(parsed.username)
  const password = decodeURIComponent(parsed.password)
  return {
    connectionId: 's5-integration', revision: 1, driverId: driverId('oracledb'), productId: productId('oracle'),
    options: { host: parsed.hostname, port: Number(parsed.port || 1521), user, service: parsed.pathname.replace(/^\/+/, ''), tls: 'disabled' },
    secrets: password === '' ? {} : { password }, namespace, access: 'read-write',
    timeouts: { connectMs: 20_000, statementMs: 30_000 }, signal: SIGNAL(), ...extra,
  }
}

async function connect(namespace: readonly string[] = [], extra: Partial<ConnectRequest> = {}): Promise<Session> {
  const { runtime } = await oracleRuntime()
  return await runtime.connect(connectRequest(namespace, extra))
}

function exec(session: Session, sql: string, extra: Partial<ExecuteRequest> = {}): Promise<StatementOutcome> {
  return session.execute({ sql, maxRows: 50, fetchSize: 50, offset: 0, continuable: false, signal: SIGNAL(), ...extra })
}

function rowsOf(outcome: StatementOutcome): RowsResult {
  const set = outcome.results[0]!
  if (set.kind !== 'rows') throw new Error(`expected a rows result, got "${set.kind}"`)
  return set
}
function statusOf(outcome: StatementOutcome): StatusResult {
  const set = outcome.results[0]!
  if (set.kind !== 'status') throw new Error(`expected a status result, got "${set.kind}"`)
  return set
}
function cellText(cell: CellValue | undefined): string {
  if (cell === undefined) return ''
  if ('value' in cell) return String(cell.value)
  if ('raw' in cell) return String(cell.raw)
  if (cell.kind === 'null') return ''
  return JSON.stringify(cell)
}

/** The failure of a statement, as the runtime classifier reports it. */
async function failure(work: Promise<unknown>): Promise<DriverError> {
  const error = await work.then(() => undefined, (reason: unknown) => reason)
  assert.ok(error !== undefined, 'the statement should have failed')
  return classifyOracleError(error)
}

async function runAll(session: Session, statements: readonly string[]): Promise<void> {
  for (const sql of statements) await exec(session, sql)
}

/** Drops every S5_ object of the connecting user (whatever the previous run left). */
async function dropFixtures(session: Session): Promise<void> {
  const objects = rowsOf(await exec(session, "SELECT object_type, object_name FROM user_objects WHERE object_name LIKE 'S5\\_%' ESCAPE '\\' ORDER BY object_name, object_type"))
  const mviews = new Set(objects.rows.filter((row) => cellText(row[0]) === 'MATERIALIZED VIEW').map((row) => cellText(row[1])))
  const order = ['TRIGGER', 'VIEW', 'MATERIALIZED VIEW', 'PACKAGE BODY', 'TYPE BODY', 'FUNCTION', 'PROCEDURE', 'PACKAGE', 'TYPE', 'TABLE', 'SEQUENCE', 'SYNONYM']
  const drops = [...objects.rows]
    // Partitions go with their table; the TABLE row of a materialized view is dropped with the view (DROP TABLE answers ORA-12083).
    .filter((row) => cellText(row[0]) !== 'TABLE PARTITION' && (cellText(row[0]) !== 'TABLE' || !mviews.has(cellText(row[1]))))
    .sort((left, right) => order.indexOf(cellText(left[0])) - order.indexOf(cellText(right[0])))
  for (const row of drops) {
    const type = cellText(row[0])
    const kind = type === 'PACKAGE BODY' ? 'PACKAGE' : type === 'TYPE BODY' ? 'TYPE' : type
    await exec(session, `DROP ${kind} "${cellText(row[1])}"`).catch(() => undefined)
  }
  await exec(session, "DELETE FROM plan_table WHERE statement_id LIKE 'DC_%'").catch(() => undefined)
}

/** Rebuilds the fixtures under the connecting user. */
async function rebuildFixtures(session: Session): Promise<void> {
  await dropFixtures(session)
  await runAll(session, [
    `CREATE TABLE s5_types (
      id NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      b BOOLEAN, j JSON, ts TIMESTAMP(6), tstz TIMESTAMP(6) WITH TIME ZONE, tsltz TIMESTAMP(6) WITH LOCAL TIME ZONE,
      iv INTERVAL DAY(3) TO SECOND(6), iy INTERVAL YEAR(3) TO MONTH, d DATE,
      n NUMBER, n2 NUMBER(10,2), ni NUMBER(10), f FLOAT(50), bf BINARY_FLOAT, bd BINARY_DOUBLE,
      v VARCHAR2(100), nv NVARCHAR2(50), c CHAR(5), r RAW(16), lr LONG RAW, cl CLOB, bl BLOB, nc NCLOB,
      created DATE DEFAULT SYSDATE NOT NULL, virt AS (n + 1),
      CONSTRAINT s5_types_n2 CHECK (n2 >= 0))`,
    "COMMENT ON TABLE s5_types IS 'types table'",
    "COMMENT ON COLUMN s5_types.v IS 'a varchar column'",
    `INSERT INTO s5_types (b, j, ts, tstz, tsltz, iv, iy, d, n, n2, ni, f, bf, bd, v, nv, c, r, lr, cl, bl, nc)
      VALUES (TRUE, '{"k": 12345678901234567890, "n": 1.50, "s": "x;y"}', TIMESTAMP '2024-01-01 12:34:56.789123',
              TIMESTAMP '2024-01-01 12:34:56.789123 +08:00', TIMESTAMP '2024-01-01 12:34:56.789123 +08:00',
              INTERVAL '1 02:03:04.5' DAY TO SECOND, INTERVAL '1-6' YEAR TO MONTH, DATE '2024-01-01',
              123456789012345678901234567890.1234, 12.34, 42, 1.5, 1.5, 1.5, 'hello', 'nhello', 'abc', HEXTORAW('010203'), HEXTORAW('040506'),
              'clob text', HEXTORAW('070809'), 'nclob text')`,
    `INSERT INTO s5_types (b, j, iv, iy, d, n, bd, bf) VALUES (FALSE, 'null', INTERVAL '-3' HOUR, INTERVAL '-1-6' YEAR TO MONTH, DATE '2024-12-31', -0.5, BINARY_DOUBLE_NAN, BINARY_DOUBLE_INFINITY)`,
    `INSERT INTO s5_types (cl, bl, nc) VALUES (TO_CLOB(RPAD('c', 4000, 'c')) || TO_CLOB(RPAD('d', 4000, 'd')) || TO_CLOB(RPAD('e', 4000, 'e')), HEXTORAW(RPAD('AB', 2000, 'AB')) || HEXTORAW(RPAD('CD', 2000, 'CD')), RPAD('n', 3000, 'n'))`,
    'CREATE TABLE s5_heap (name VARCHAR2(50), n NUMBER)',
    "INSERT INTO s5_heap VALUES ('first', 1)",
    "INSERT INTO s5_heap VALUES ('second', 2)",
    'CREATE TABLE s5_ref (id NUMBER PRIMARY KEY, u VARCHAR2(10) UNIQUE)',
    "INSERT INTO s5_ref VALUES (1, 'a')",
    `CREATE TABLE s5_err (id NUMBER PRIMARY KEY, name VARCHAR2(10) NOT NULL, n NUMBER CHECK (n > 0), pid NUMBER REFERENCES s5_ref (id) ON DELETE CASCADE)`,
    "INSERT INTO s5_err VALUES (1, 'a', 1, 1)",
    'CREATE TABLE s5_events (id NUMBER, created DATE) PARTITION BY RANGE (created) (PARTITION s5_p1 VALUES LESS THAN (DATE \'2024-01-01\'), PARTITION s5_p2 VALUES LESS THAN (MAXVALUE))',
    'CREATE TABLE s5_acct (id NUMBER PRIMARY KEY, balance NUMBER)',
    'INSERT INTO s5_acct VALUES (1, 100)',
    'CREATE SEQUENCE s5_seq START WITH 10 INCREMENT BY 2 CACHE 5',
    'CREATE OR REPLACE TRIGGER s5_trg BEFORE INSERT OR UPDATE OF n ON s5_types FOR EACH ROW WHEN (new.n > 100) BEGIN :new.v := UPPER(:new.v); END',
    'CREATE OR REPLACE VIEW s5_view AS SELECT id, v FROM s5_types',
    'CREATE MATERIALIZED VIEW s5_mv BUILD IMMEDIATE REFRESH FORCE ON DEMAND AS SELECT COUNT(*) AS c FROM s5_ref',
    'CREATE SYNONYM s5_syn FOR s5_types',
    'CREATE SYNONYM s5_syn2 FOR s5_syn',
    'CREATE OR REPLACE PACKAGE s5_pkg AS PROCEDURE p; FUNCTION f RETURN NUMBER; END',
    'CREATE OR REPLACE PACKAGE BODY s5_pkg AS PROCEDURE p IS BEGIN NULL; END; FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; END',
    'CREATE OR REPLACE PROCEDURE s5_proc (p IN NUMBER) IS BEGIN NULL; END',
    'CREATE OR REPLACE FUNCTION s5_func (p VARCHAR2) RETURN NUMBER IS BEGIN RETURN LENGTH(p); END',
    'CREATE OR REPLACE FUNCTION s5_func (p NUMBER) RETURN NUMBER IS BEGIN RETURN p; END',
    'CREATE OR REPLACE TYPE s5_type AS OBJECT (x NUMBER, MEMBER FUNCTION get RETURN NUMBER)',
    'CREATE OR REPLACE TYPE BODY s5_type AS MEMBER FUNCTION get RETURN NUMBER IS BEGIN RETURN x; END; END',
  ])
}

s5Test('fixtures rebuild under the connecting user', async () => {
  const session = await connect()
  try {
    await rebuildFixtures(session)
    const left = rowsOf(await exec(session, "SELECT COUNT(*) AS c FROM user_objects WHERE object_name LIKE 'S5\\_%' ESCAPE '\\'"))
    assert.ok(Number(cellText(left.rows[0]![0])) >= 15, cellText(left.rows[0]![0]))
  } finally { await session.close().catch(() => undefined) }
})

s5Test('every Oracle type decodes canonically: bool, raw JSON, millisecond timestamps with local offsets, PG interval text, exact NUMBER text, IEEE specials', async () => {
  const session = await connect()
  try {
    const result = rowsOf(await exec(session, 'SELECT * FROM s5_types ORDER BY id'))
    const byName = new Map(result.columns.map((column, index) => [column.name, index]))
    const col = (name: string): CellValue | undefined => result.rows[0]![byName.get(name)!]
    assert.equal(cellText(col('ID')), '1')
    assert.deepEqual(col('B'), { kind: 'bool', value: true }, '23ai BOOLEAN arrives as a JS boolean')
    assert.deepEqual(col('J'), { kind: 'json', raw: '{"k":12345678901234567890,"n":1.5,"s":"x;y"}' }, 'the server text (Oracle re-serialises its JSON type): a 20-digit integer stays exact')
    assert.deepEqual(col('TS'), { kind: 'temporal', subtype: 'timestamp', value: '2024-01-01 12:34:56.789', precision: 3 }, 'microseconds are lost in the JS Date path (README): .789123 → .789')
    const tstz = col('TSTZ') as Extract<CellValue, { kind: 'temporal' }>
    assert.equal(tstz.subtype, 'timestamptz')
    assert.match(tstz.value, /^2024-01-01 12:34:56\.789 [+-]\d{2}:\d{2}$/, `rendered in the Node process offset, never Date#toString(): ${tstz.value}`)
    assert.equal((col('TSLTZ') as { subtype: string }).subtype, 'timestamptz')
    assert.deepEqual(col('IV'), { kind: 'temporal', subtype: 'interval', value: '1 day 02:03:04.5' })
    assert.deepEqual(col('IY'), { kind: 'temporal', subtype: 'interval', value: '1 year 6 mons' })
    assert.deepEqual(col('D'), { kind: 'temporal', subtype: 'timestamp', value: '2024-01-01 00:00:00' }, 'Oracle DATE carries a time')
    assert.deepEqual(col('N'), { kind: 'decimal', value: '123456789012345678901234567890.1234' })
    assert.deepEqual(col('N2'), { kind: 'decimal', value: '12.34', scale: 2 })
    assert.deepEqual(col('NI'), { kind: 'decimal', value: '42', scale: 0 })
    assert.deepEqual(col('F'), { kind: 'decimal', value: '1.5' })
    assert.deepEqual(col('BF'), { kind: 'number', value: 1.5 })
    assert.deepEqual(col('BD'), { kind: 'number', value: 1.5 })
    assert.deepEqual(col('V'), { kind: 'text', value: 'hello' })
    assert.deepEqual(col('NV'), { kind: 'text', value: 'nhello' })
    assert.deepEqual(col('C'), { kind: 'text', value: 'abc  ' }, 'CHAR(5) is blank-padded the way Oracle stores it')
    assert.deepEqual(col('R'), { kind: 'bytes', base64: 'AQID', length: 3 })
    assert.deepEqual(col('LR'), { kind: 'bytes', base64: 'BAUG', length: 3 })
    assert.deepEqual(col('CL'), { kind: 'text', value: 'clob text' })
    assert.deepEqual(col('BL'), { kind: 'bytes', base64: 'BwgJ', length: 3 })
    assert.deepEqual(col('NC'), { kind: 'text', value: 'nclob text' })
    assert.equal(cellText(col('VIRT')), '123456789012345678901234567891.1234', 'the virtual column is n + 1')
    // Row 2: FALSE, negative intervals, the IEEE specials of BINARY_DOUBLE / BINARY_FLOAT as text under the STRING fetch.
    const second = result.rows[1]!
    assert.match(cellText(second[byName.get('VIRT')!]), /^\.?5$/, 'the virtual column of row 2 spells .5 the way the server does')
    assert.deepEqual(second[byName.get('B')!], { kind: 'bool', value: false })
    assert.deepEqual(second[byName.get('IV')!], { kind: 'temporal', subtype: 'interval', value: '-03:00:00' })
    assert.deepEqual(second[byName.get('IY')!], { kind: 'temporal', subtype: 'interval', value: '-1 year 6 mons' })
    assert.deepEqual(second[byName.get('N')!], { kind: 'decimal', value: '-.5' })
    assert.deepEqual(second[byName.get('BD')!], { kind: 'float-special', value: 'NaN' })
    assert.deepEqual(second[byName.get('BF')!], { kind: 'float-special', value: 'Infinity' })
    assert.deepEqual(second[byName.get('J')!], { kind: 'json', raw: 'null' })
    // Column metadata: declared bounds come from the driver's metadata.
    const meta = Object.fromEntries(result.columns.map((column) => [column.name, column]))
    assert.deepEqual([meta['N2']?.nativeType, meta['N2']?.precision, meta['N2']?.scale], ['NUMBER(10,2)', 10, 2])
    assert.deepEqual([meta['N']?.nativeType, meta['N']?.precision], ['NUMBER', undefined], 'an unscaled NUMBER never gets a precision')
    assert.equal(meta['V']?.length, 100)
    assert.equal(meta['TS']?.precision, 6)
    assert.equal(meta['B']?.logicalType, 'bool')
    assert.equal(meta['J']?.logicalType, 'json')
    assert.equal(meta['VIRT']?.logicalType, 'decimal')
    // Binds round-trip: a timestamptz cell (local offset text), an interval cell and a JSON cell go back in as text.
    const bound = rowsOf(await exec(session, 'SELECT :1 AS ts, :2 AS tstz, :3 AS iv, :4 AS iy, :5 AS j, :6 AS big FROM dual', {
      params: [
        { kind: 'temporal', subtype: 'timestamp', value: '2024-01-01 12:34:56.789' }, { kind: 'temporal', subtype: 'timestamptz', value: '2024-01-01 12:34:56.789 +08:00' },
        { kind: 'temporal', subtype: 'interval', value: '1 day 02:03:04' }, { kind: 'temporal', subtype: 'interval', value: '1 year 6 mons' },
        { kind: 'json', raw: '{"z": 1}' }, { kind: 'decimal', value: '123456789012345678901234.5678' },
      ],
    }))
    assert.deepEqual(bound.rows[0]!.map(cellText), ['2024-01-01 12:34:56.789', '2024-01-01 12:34:56.789 +08:00', '1 02:03:04', '1-6', '{"z": 1}', '123456789012345678901234.5678'], 'interval cells bind as Oracle interval text (INTERVAL … DAY TO SECOND / YEAR TO MONTH)')
    // A bind into an INTERVAL column converts through that text.
    assert.equal(statusOf(await exec(session, 'UPDATE s5_types SET iv = :1, iy = :2 WHERE id = 2', { params: [{ kind: 'temporal', subtype: 'interval', value: '2 days 03:00:00' }, { kind: 'temporal', subtype: 'interval', value: '2 years' }] })).affectedRows, 1)
    const stored = rowsOf(await exec(session, 'SELECT iv, iy FROM s5_types WHERE id = 2'))
    assert.deepEqual(stored.rows[0]!.map(cellText), ['2 days 03:00:00', '2 years'])
    await exec(session, "UPDATE s5_types SET iv = INTERVAL '-3' HOUR, iy = INTERVAL '-1-6' YEAR TO MONTH WHERE id = 2")
  } finally { await session.close().catch(() => undefined) }
})

s5Test('LOBs: whole values without a limit; at most maxCellBytes of each with one, marked truncated', async () => {
  const session = await connect()
  try {
    const whole = rowsOf(await exec(session, 'SELECT cl, bl, nc FROM s5_types WHERE id = 3'))
    assert.deepEqual(whole.rows[0]!.map((cell) => (cell.kind === 'text' ? cell.value.length : cell.kind === 'bytes' ? cell.length : -1)), [12000, 2000, 3000])
    const cut = rowsOf(await exec(session, 'SELECT cl, bl, nc FROM s5_types WHERE id = 3', { maxCellBytes: 16 }))
    assert.deepEqual(cut.rows[0], [
      { kind: 'text', value: 'cccccccccccccccc', truncated: true },
      { kind: 'bytes', base64: Buffer.alloc(16, 0xab).toString('base64'), length: 16, truncated: true },
      { kind: 'text', value: 'nnnnnnnnnnnnnnnn', truncated: true },
    ])
    // A cursor page reads its locators the same way.
    const page = rowsOf(await exec(session, 'SELECT cl FROM s5_types WHERE id = 3', { maxCellBytes: 8, continuable: true }))
    assert.deepEqual(page.rows[0], [{ kind: 'text', value: 'cccccccc', truncated: true }])
    assert.equal(page.hasMore, false)
    await session.facets.continuation!.close()
  } finally { await session.close().catch(() => undefined) }
})

s5Test('transactions: isolation and read-only begin reach the server, savepoints undo, DDL commits implicitly, the server flag is the truth', async () => {
  const session = await connect()
  try {
    const tx = session.facets.transaction!
    const signal = SIGNAL()
    assert.deepEqual(await tx.status(), { state: 'none' })
    await tx.begin(signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false })
    // Savepoints: a ROLLBACK TO undoes the statements after it and keeps the transaction open.
    await tx.savepoint!('sp1', signal)
    await exec(session, 'INSERT INTO s5_acct VALUES (2, 2)')
    await tx.savepoint!('sp2', signal)
    await exec(session, 'INSERT INTO s5_acct VALUES (3, 3)')
    await tx.rollbackTo!('sp2', signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false })
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT COUNT(*) AS c FROM s5_acct')).rows[0]![0]), '2', 'row 3 is gone, row 2 (before sp2) stays')
    // A statement-level failure leaves the transaction open (Oracle never enters an aborted state).
    const division = await failure(exec(session, 'SELECT 1/0 FROM dual'))
    assert.equal(division.kind, 'data')
    assert.equal(division.driverCode, 'ORA-01476')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false })
    assert.deepEqual(await tx.commit(signal), { commandTag: 'COMMIT' })
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'committed' })
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT COUNT(*) AS c FROM s5_acct')).rows[0]![0]), '2')
    await exec(session, 'DELETE FROM s5_acct WHERE id = 2')

    // Isolation levels: the server's own view of the transaction agrees with status().
    for (const level of ['read-committed', 'serializable'] as const) {
      await tx.begin(signal, { isolation: level })
      assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: level })
      const server = rowsOf(await exec(session, "SELECT v.value AS lvl FROM v$ses_optimizer_env v JOIN v$session s ON s.sid = v.sid WHERE s.audsid = SYS_CONTEXT('USERENV','SESSIONID') AND v.name = 'transaction_isolation_level'"))
      assert.equal(cellText(server.rows[0]![0]).toLowerCase(), level === 'serializable' ? 'serializable' : 'read_commited', "the server's own spelling (ORA's `read_commited`)")
      assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: level })
      await tx.rollback(signal)
    }
    // READ ONLY begin: the server refuses the write as a permission failure; the transaction stays open.
    await tx.begin(signal, { readOnly: true })
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'serializable' })
    const readOnly = await failure(exec(session, "INSERT INTO s5_acct VALUES (9, 9)"))
    assert.equal(readOnly.kind, 'permission')
    assert.equal(readOnly.driverCode, 'ORA-01456')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'serializable' }, 'the read-only transaction is still open after the refused write')
    await tx.rollback(signal)
    for (const isolation of ['read-uncommitted', 'repeatable-read', 'snapshot'] as const) {
      await assert.rejects(() => tx.begin(signal, { isolation }), (error: unknown) => (error as DriverError).kind === 'unsupported' && (error as DriverError).driverCode === 'DC-ISOLATION-UNSUPPORTED')
    }
    await assert.rejects(() => tx.savepoint!('bad name', signal), (error: unknown) => (error as DriverError).driverCode === 'DC_SAVEPOINT_NAME')

    // DDL inside a managed transaction commits implicitly: the server flag reports the transaction closed.
    await tx.begin(signal)
    await exec(session, 'INSERT INTO s5_acct VALUES (4, 4)')
    // ALTER SESSION is session control, not DDL: the real server flag stays open and committed work survives.
    await exec(session, 'ALTER SESSION SET NLS_SORT = BINARY')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false }, 'ALTER SESSION did not end the transaction')
    await exec(session, 'CREATE TABLE s5_ddl_tx (id NUMBER)')
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'implicit-commit' }, 'CREATE committed the transaction')
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT COUNT(*) AS c FROM s5_acct WHERE id = 4')).rows[0]![0]), '1', 'the INSERT before the DDL was committed with it')
    await exec(session, 'DROP TABLE s5_ddl_tx')
    await exec(session, 'DELETE FROM s5_acct WHERE id = 4')
    // After the server ended the managed transaction, the same lease runs remaining statements in
    // autocommit (Host's implicit-commit contract); a new managed transaction can begin at once.
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'implicit-commit' })
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT COUNT(*) AS c FROM s5_acct WHERE id = 4')).rows[0]![0]), '0', 'the DELETE ran in autocommit')
    await tx.begin(signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false })
    await tx.rollback(signal)
    // A ROLLBACK TO an unknown savepoint fails (ORA-01086) and leaves the DML transaction open: status() reports the server flag.
    await tx.begin(signal)
    await exec(session, 'INSERT INTO s5_acct VALUES (5, 5)')
    const unknown = await failure(tx.rollbackTo!('never_was', signal))
    assert.equal(unknown.kind, 'data')
    assert.equal(unknown.driverCode, 'ORA-01086')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false })
    await tx.rollback(signal)
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT COUNT(*) AS c FROM s5_acct WHERE id = 5')).rows[0]![0]), '0')
    // Outside a managed transaction autocommit is on: a hand-written SET TRANSACTION is committed at once
    // (the server flag reports the transaction closed) — the mirror follows the server, not the statement text.
    await exec(session, 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
    // A COMMIT with nothing open is answered with the COMMIT tag.
    assert.deepEqual(await tx.commit(signal), { commandTag: 'COMMIT' })
  } finally { await session.close().catch(() => undefined) }
})

s5Test('PL/SQL compilation: errors fail the CREATE as a data error naming the compiler text; compiler warnings become the statement diagnostics', async () => {
  const session = await connect()
  try {
    const broken = await failure(exec(session, 'CREATE OR REPLACE PROCEDURE s5_bad IS BEGIN nope; END;'))
    assert.equal(broken.kind, 'data')
    assert.equal(broken.driverCode, 'NJS-700')
    assert.match(broken.message, /S5_BAD \[procedure\] was created with compilation errors \(ORA-24344\): PLS-00201: identifier 'NOPE' must be declared \(line 1, col \d+\)/)
    assert.equal(broken.retryable, false)
    const state = rowsOf(await exec(session, "SELECT status FROM user_objects WHERE object_name = 'S5_BAD'"))
    assert.equal(cellText(state.rows[0]![0]), 'INVALID', 'the object exists but is invalid')
    // The object cannot be used until it compiles.
    const use = await failure(exec(session, 'BEGIN s5_bad; END;'))
    assert.equal(use.kind, 'data')
    assert.equal(use.driverCode, 'ORA-06550')
    // Fixed: a status result with no diagnostics.
    const fixed = statusOf(await exec(session, 'CREATE OR REPLACE PROCEDURE s5_bad IS BEGIN NULL; END;'))
    assert.equal(fixed.commandTag, 'CREATE')
    assert.deepEqual(fixed.warnings, [])
    // With PLSQL_WARNINGS on, the compiler's warnings ride along (a VIEW created with FORCE reports ORA-00904 the same way).
    await exec(session, "ALTER SESSION SET PLSQL_WARNINGS = 'ENABLE:ALL'")
    const warned = statusOf(await exec(session, 'CREATE OR REPLACE PROCEDURE s5_warn IS x VARCHAR2(32767); BEGIN x := \'a\'; END;'))
    assert.ok(warned.warnings.some((warning) => warning.level === 'warning' && /^PLW-/.test(warning.code ?? '') && /S5_WARN/.test(warning.message)), JSON.stringify(warned.warnings))
    const forceView = await failure(exec(session, 'CREATE OR REPLACE FORCE VIEW s5_badview AS SELECT nope FROM dual'))
    assert.equal(forceView.kind, 'data')
    assert.match(forceView.message, /S5_BADVIEW \[view\] was created with compilation errors.*ORA-00904: "NOPE": invalid identifier/)
    // ALTER … COMPILE goes through the same path; a trigger compiled with errors is reported too.
    const recompiled = await failure(exec(session, 'CREATE OR REPLACE PROCEDURE s5_bad IS BEGIN nope2; END;'))
    assert.match(recompiled.message, /NOPE2/)
    await exec(session, 'DROP PROCEDURE s5_bad')
    await exec(session, 'DROP PROCEDURE s5_warn')
    await exec(session, 'DROP VIEW s5_badview')
    // A package body that does not compile names the body.
    const body = await failure(exec(session, 'CREATE OR REPLACE PACKAGE BODY s5_pkg AS PROCEDURE p IS BEGIN nope; END; END;'))
    assert.match(body.message, /S5_PKG \[package body\]/)
    await exec(session, 'CREATE OR REPLACE PACKAGE BODY s5_pkg AS PROCEDURE p IS BEGIN NULL; END; FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; END;')
  } finally { await session.close().catch(() => undefined) }
})

s5Test('error classification matrix: constraint details, syntax positions, missing objects, data errors, cancel, timeout', async () => {
  const { runtime } = await oracleRuntime()
  const session = await connect()
  try {
    const schema = (await session.facets.catalog!.namespaces(SIGNAL())).find((entry) => entry.isDefault === true)!.path[0]!
    await session.facets.catalog!.describe({ namespace: [schema], name: 'S5_ERR' }, SIGNAL())
    const expect = async (sql: string, kind: DriverError['kind'], driverCode: string, check?: (error: DriverError) => void): Promise<DriverError> => {
      const error = await failure(exec(session, sql).catch((raw: unknown) => { throw runtime.classifyError(raw) }))
      assert.equal(error.kind, kind, `${sql} → ${error.kind} (${error.driverCode}): ${error.message}`)
      assert.equal(error.driverCode, driverCode, sql)
      assert.equal(error.retryable, kind === 'transient' || kind === 'timeout', `${sql}: retryable`)
      check?.(error)
      return error
    }
    const unique = await expect("INSERT INTO s5_err VALUES (1, 'b', 1, NULL)", 'constraint', 'ORA-00001')
    assert.match(unique.details?.constraint ?? '', /^SYS_C\d+$/, '23ai names the constraint')
    assert.equal(unique.details?.table, 'S5_ERR', '23ai names the table in the message')
    assert.equal(unique.details?.column, 'ID')
    await expect("INSERT INTO s5_err (id, name) VALUES (2, NULL)", 'constraint', 'ORA-01400', (error) => { assert.equal(error.details?.table, 'S5_ERR'); assert.equal(error.details?.column, 'NAME') })
    await expect("INSERT INTO s5_err VALUES (2, 'b', -1, NULL)", 'constraint', 'ORA-02290', (error) => {
      assert.match(error.details?.constraint ?? '', /^SYS_C\d+$/)
      assert.equal(error.details?.table, 'S5_ERR', 'the owner-qualified constraint cache still resolves the described table')
    })
    await expect("INSERT INTO s5_err VALUES (2, 'b', 1, 999)", 'constraint', 'ORA-02291', (error) => assert.match(error.details?.constraint ?? '', /^SYS_C\d+$/))
    await expect("INSERT INTO s5_err VALUES (2, 'abcdefghijklmnop', 1, NULL)", 'constraint', 'ORA-12899', (error) => { assert.equal(error.details?.table, 'S5_ERR'); assert.equal(error.details?.column, 'NAME') })
    await expect('SELEC 1 FROM dual', 'syntax', 'ORA-00900', (error) => assert.equal(error.details?.position, 1))
    await expect('SELECT 1 FROM', 'syntax', 'ORA-00903', (error) => assert.equal(error.details?.position, 14))
    await expect('SELECT nope FROM s5_err', 'not-found', 'ORA-00904', (error) => assert.equal(error.details?.column, 'NOPE'))
    await expect('SELECT * FROM s5_nope', 'not-found', 'ORA-00942')
    await expect('SELECT s5_noseq.NEXTVAL FROM dual', 'not-found', 'ORA-02289')
    await expect("SELECT TO_NUMBER('abc') FROM dual", 'data', 'ORA-01722')
    await expect('SELECT 1/0 FROM dual', 'data', 'ORA-01476')
    await expect("SELECT TO_DATE('2024-13-01', 'YYYY-MM-DD') FROM dual", 'data', 'ORA-01843')
    await expect("BEGIN RAISE_APPLICATION_ERROR(-20001, 'custom'); END;", 'data', 'ORA-20001')
    await expect('BEGIN nope; END;', 'data', 'ORA-06550')
    await expect('ALTER SESSION SET CURRENT_SCHEMA = "no_such_schema"', 'not-found', 'ORA-01435')
    // A bind count mismatch is the driver's own refusal (NJS-098): a statement-level failure, never a dead session.
    const bindMismatch = await failure(exec(session, 'SELECT :1 AS a, :2 AS b FROM dual', { params: [{ kind: 'text', value: 'one' }] }))
    assert.equal(bindMismatch.kind, 'data')
    assert.equal(bindMismatch.driverCode, 'NJS-098')
    assert.deepEqual(await session.facets.transaction!.status(), { state: 'none' }, 'the session is intact after every statement-level failure')

    // cancel: the statement is broken and settles as cancelled; the session stays usable.
    const controller = new AbortController()
    const sleeping = exec(session, 'BEGIN DBMS_SESSION.SLEEP(5); END;', { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 300))
    controller.abort()
    const cancelled = await failure(sleeping)
    assert.equal(cancelled.kind, 'cancelled')
    assert.equal(cancelled.retryable, false)
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT 1 AS ok FROM dual')).rows[0]![0]), '1')
    await session.cancel('user')
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT 2 AS ok FROM dual')).rows[0]![0]), '2', 'cancel on an idle session is a no-op')

    // timeout: the connection's own call timeout (timeouts.statementMs) ends the statement as retryable.
    const bounded = await connect([], { timeouts: { connectMs: 20_000, statementMs: 500 } })
    try {
      const timedOut = await failure(exec(bounded, 'BEGIN DBMS_SESSION.SLEEP(3); END;'))
      assert.equal(timedOut.kind, 'timeout')
      assert.equal(timedOut.driverCode, 'NJS-123')
      assert.equal(timedOut.retryable, true)
      assert.equal(cellText(rowsOf(await exec(bounded, 'SELECT 1 AS ok FROM dual')).rows[0]![0]), '1', 'usable after the call timeout')
    } finally { await bounded.close().catch(() => undefined) }

    // deadlock: two sessions each lock a committed row the other then wants; the server breaks the cycle with ORA-00060 (transient).
    await exec(session, 'INSERT INTO s5_acct VALUES (2, 2)')
    const other = await connect()
    try {
      await session.facets.transaction!.begin(SIGNAL())
      await other.facets.transaction!.begin(SIGNAL())
      await exec(session, 'UPDATE s5_acct SET balance = balance WHERE id = 1')
      await exec(other, 'UPDATE s5_acct SET balance = balance WHERE id = 2')
      const settle = (work: Promise<StatementOutcome>, who: Session) => work.then(
        (outcome) => ({ outcome, error: undefined, who }),
        (error: unknown) => ({ outcome: undefined, error: classifyOracleError(error), who }),
      )
      const waiter = settle(exec(other, 'UPDATE s5_acct SET balance = balance WHERE id = 1'), other)
      await new Promise((resolve) => setTimeout(resolve, 400))
      const holder = settle(exec(session, 'UPDATE s5_acct SET balance = balance WHERE id = 2'), session)
      // The session that completes the cycle gets ORA-00060 (its statement, not its transaction, is rolled back);
      // the other one keeps waiting for the lock the first transaction still holds until that transaction ends.
      const first = await Promise.race([waiter, holder])
      assert.equal(first.error?.driverCode, 'ORA-00060', first.error === undefined ? 'the waiting statement succeeded' : `${first.error.kind} ${first.error.driverCode}`)
      assert.equal(first.error?.kind, 'transient')
      assert.equal(first.error?.retryable, true)
      await first.who.facets.transaction!.rollback(SIGNAL()).catch(() => undefined)
      const second = await Promise.race([Promise.all([waiter, holder]), new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000))])
      assert.ok(second !== null, 'the remaining waiter proceeds once the deadlocked transaction ends')
      assert.ok(second.every((entry) => entry.error === undefined || entry.error.driverCode === 'ORA-00060'), second.map((entry) => entry.error?.driverCode).join(' | '))
      const deadlockStatus = await session.facets.transaction!.status()
      assert.ok(deadlockStatus.state === 'open'
        ? deadlockStatus.aborted === false
        : deadlockStatus.state === 'ended' && (deadlockStatus.disposition === 'error-rollback' || deadlockStatus.disposition === 'rolled-back'),
      'a deadlock either stays usable or reports an explicit rollback disposition')
      await session.facets.transaction!.rollback(SIGNAL()).catch(() => undefined)
      await other.facets.transaction!.rollback(SIGNAL()).catch(() => undefined)
      await exec(session, 'DELETE FROM s5_acct WHERE id = 2')
    } finally { await other.close().catch(() => undefined) }
  } finally { await session.close().catch(() => undefined) }
})

s5Test('session administration: wait events and blockers from V$SESSION, terminate through ALTER SYSTEM KILL SESSION', async () => {
  const session = await connect()
  const others: Session[] = []
  try {
    const signal = SIGNAL()
    const sessions = session.facets.sessions!
    const selfRow = (await sessions.list(signal)).find((row) => row.self === true)
    assert.ok(selfRow !== undefined, 'the workbench session is listed and marked as self')
    assert.equal(typeof selfRow.waitEvent, 'string')
    await assert.rejects(() => sessions.kill(selfRow!.id, { mode: 'terminate' }, signal), (error: unknown) => (error as DriverError).driverCode === 'DC-SESSION-SELF')
    await assert.rejects(() => sessions.kill(selfRow!.id, { mode: 'cancel' }, signal), (error: unknown) => (error as DriverError).kind === 'unsupported' && (error as DriverError).featureId === 'session.kill')

    // Blockers: a locker holds a row; the waiter's listing names the locker.
    const locker = await connect()
    const waiter = await connect()
    others.push(locker, waiter)
    await locker.facets.transaction!.begin(signal)
    await exec(locker, 'UPDATE s5_acct SET balance = balance WHERE id = 1')
    const blocked = exec(waiter, 'UPDATE s5_acct SET balance = balance + 1 WHERE id = 1')
    await new Promise((resolve) => setTimeout(resolve, 600))
    const listing = await sessions.list(signal)
    const lockerRow = (await locker.facets.sessions!.list(signal)).find((row) => row.self === true)!
    const waitingRow = listing.find((row) => row.self !== true && row.state === 'ACTIVE' && row.blockedBy !== undefined && row.statement?.includes('s5_acct') === true)
    assert.ok(waitingRow !== undefined, JSON.stringify(listing.filter((row) => row.state === 'ACTIVE').map((row) => [row.id, row.state, row.waitEvent, row.blockedBy, row.statement?.slice(0, 40)])))
    assert.deepEqual(waitingRow.blockedBy, [String(lockerRow.id)])
    assert.match(waitingRow.waitEvent ?? '', /^Application:enq: TX - row lock contention$/)
    await locker.facets.transaction!.rollback(signal)
    await blocked
    assert.equal(cellText(rowsOf(await exec(waiter, 'SELECT balance FROM s5_acct WHERE id = 1')).rows[0]![0]), '101')
    await exec(session, 'UPDATE s5_acct SET balance = 100 WHERE id = 1')

    // terminate: the other session's statement dies and its session is no longer usable. ALTER SYSTEM needs a
    // privilege developer accounts lack: the refusal is a permission failure, never a broken listing.
    const victim = await connect()
    others.push(victim)
    const victimPending = exec(victim, 'BEGIN DBMS_SESSION.SLEEP(4); END;', { signal: new AbortController().signal })
    // The settlement is observed through a side promise; a refusal path that ends the test early must not leave it unhandled.
    const victimSettled = victimPending.then(() => undefined, (error: unknown) => classifyOracleError(error))
    victimPending.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const victimRow = (await sessions.list(signal)).find((row) => row.self !== true && row.state === 'ACTIVE' && row.statement?.includes('SLEEP(4)') === true)
    assert.ok(victimRow !== undefined, 'the sleeper is listed with its statement text')
    assert.match(victimRow.waitEvent ?? '', /^(?:Idle|User I\/O|Application|Other|Concurrency):/, `a sleeping session waits on its timer: ${String(victimRow.waitEvent)}`)
    const killed = await sessions.kill(victimRow.id, { mode: 'terminate' }, signal).then(() => 'killed' as const, (error: unknown) => classifyOracleError(error))
    if (killed !== 'killed') {
      assert.equal(killed.kind, 'permission', `ALTER SYSTEM KILL SESSION needs the ALTER SYSTEM privilege: ${killed.kind} ${killed.driverCode}: ${killed.message}`)
      assert.equal(killed.driverCode, 'ORA-01031')
      // The victim survives the refused kill: cancel its statement instead (a PL/SQL sleep sees the break when it returns).
      await victim.cancel('user')
      const cancelled = await victimSettled
      assert.ok(cancelled?.kind === 'cancelled', `the broken sleep settles as cancelled: ${String(cancelled?.kind)} ${String(cancelled?.driverCode)}`)
      assert.equal(cellText(rowsOf(await exec(victim, 'SELECT 1 AS ok FROM dual')).rows[0]![0]), '1', 'usable after the cancelled statement')
    } else {
      const terminated = await victimSettled
      assert.ok(terminated !== undefined && ['disconnect', 'cancelled', 'transient', 'timeout'].includes(terminated.kind), `${String(terminated?.kind)} ${String(terminated?.driverCode)}: ${String(terminated?.message)}`)
      await assert.rejects(() => exec(victim, 'SELECT 1 FROM dual'))
    }
  } finally {
    for (const other of others) await other.close().catch(() => undefined)
    await session.close().catch(() => undefined)
  }
})

s5Test('catalog: objects with sequence / trigger / synonym / type details, materialized views once; describe with identity, comments, defaults, checks, triggers, partition, FK rules', async () => {
  const session = await connect()
  try {
    const signal = SIGNAL()
    const catalog = session.facets.catalog!
    const namespaces = await catalog.namespaces(signal)
    const schema = (await session.facets.catalog!.namespaces(signal)).find((entry) => entry.isDefault === true)!.path[0]!
    assert.ok(namespaces.length > 0)
    const objects = await catalog.objects([schema], {}, signal)
    const byName = new Map(objects.map((object) => [object.name, object]))
    assert.equal(byName.get('S5_TYPES')?.kind, 'table')
    assert.equal(byName.get('S5_TYPES')?.comment, 'types table')
    assert.equal(byName.get('S5_VIEW')?.kind, 'view')
    assert.equal(byName.get('S5_MV')?.kind, 'materialized-view', 'listed once although ALL_OBJECTS carries a TABLE row for it too')
    assert.equal(objects.filter((object) => object.name === 'S5_MV').length, 1)
    const describedMv = await catalog.describe({ namespace: [schema], name: 'S5_MV' }, signal)
    assert.equal(describedMv.kind, 'materialized-view', 'the specific ALL_OBJECTS row wins over the synthetic TABLE row')
    assert.deepEqual(describedMv.ref, { namespace: [schema], name: 'S5_MV', kind: 'materialized-view' })
    assert.match(await catalog.ddl!({ namespace: [schema], name: 'S5_MV' }, signal), /CREATE MATERIALIZED VIEW\s+"?[^"]*"?\.?"?S5_MV"?/)
    assert.equal(byName.get('S5_SEQ')?.kind, 'sequence')
    assert.equal((byName.get('S5_SEQ')?.details as { incrementBy?: string })?.incrementBy, '2')
    assert.equal(byName.get('S5_TRG')?.kind, 'trigger')
    assert.deepEqual(byName.get('S5_TRG')?.details, { table: 'S5_TYPES', timing: 'BEFORE', event: 'INSERT, UPDATE', status: 'ENABLED' })
    assert.equal(byName.get('S5_SYN')?.kind, 'synonym')
    assert.deepEqual((byName.get('S5_SYN')?.details as { target?: unknown })?.target, { schema: schema, name: 'S5_TYPES' })
    assert.deepEqual((byName.get('S5_SYN2')?.details as { target?: unknown })?.target, { schema: schema, name: 'S5_TYPES' }, 'the chain is followed to its end')
    assert.equal(byName.get('S5_TYPE')?.kind, 'type')
    assert.equal((byName.get('S5_TYPE')?.details as { hasBody?: boolean })?.hasBody, true)
    assert.equal(byName.has('S5_PKG'), false, 'packages are routines')
    assert.deepEqual((await catalog.objects([schema], { kinds: ['sequence', 'trigger', 'synonym'] }, signal)).map((object) => object.name).sort(), ['S5_SEQ', 'S5_SYN', 'S5_SYN2', 'S5_TRG'])
    assert.deepEqual(await catalog.objects([schema], { kinds: ['foreign-table'] }, signal), [])

    const described = await catalog.describe({ namespace: [schema], name: 'S5_TYPES' }, signal)
    const columns = new Map(described.columns.map((column) => [column.name, column]))
    assert.equal(described.kind, 'table')
    assert.equal(described.comment, 'types table')
    assert.ok(!columns.has('SYS_IME_OSON'), 'the hidden JSON search column of 23ai is not listed')
    assert.deepEqual(columns.get('ID'), { name: 'ID', ordinal: 0, nativeType: 'NUMBER', logicalType: 'decimal', nullable: false, editable: false, generated: false, identity: true }, 'identity columns are not editable and carry no DEFAULT text')
    assert.equal(columns.get('V')?.comment, 'a varchar column')
    assert.equal(columns.get('V')?.length, 100)
    assert.deepEqual([columns.get('N2')?.nativeType, columns.get('N2')?.precision, columns.get('N2')?.scale], ['NUMBER(10,2)', 10, 2])
    assert.equal(columns.get('N')?.nativeType, 'NUMBER')
    assert.equal(columns.get('N')?.precision, undefined)
    assert.deepEqual([columns.get('CREATED')?.defaultValue, columns.get('CREATED')?.nullable], ['SYSDATE', false])
    assert.equal(columns.get('VIRT')?.generated, true)
    assert.equal(columns.get('VIRT')?.editable, false)
    assert.equal(columns.get('B')?.logicalType, 'bool')
    assert.equal(columns.get('TS')?.precision, 6)
    assert.equal(columns.get('R')?.length, 16)
    assert.deepEqual(described.checkConstraints, [{ name: 'S5_TYPES_N2', expression: 'n2 >= 0' }], 'NOT NULL conditions are not check constraints')
    assert.deepEqual(described.triggers, [{ name: 'S5_TRG', timing: 'BEFORE', event: 'INSERT, UPDATE' }])
    assert.deepEqual(described.rowIdentity, { kind: 'primary-key', columns: ['ID'] })
    assert.equal(described.partition, undefined)
    assert.deepEqual(described.indexes.find((index) => index.kind === 'primary')?.columns.map((column) => column.name), ['ID'])
    assert.ok(described.indexes.length === 1, JSON.stringify(described.indexes))

    const events = await catalog.describe({ namespace: [schema], name: 'S5_EVENTS' }, signal)
    assert.deepEqual(events.partition, { strategy: 'RANGE', key: 'CREATED' })
    assert.deepEqual(events.rowIdentity, { kind: 'rowid', columns: ['ROWID'] }, 'no primary key: ROWID locates the rows')
    assert.deepEqual(events.columns.map((column) => column.name), ['ID', 'CREATED', 'ROWID'])
    assert.deepEqual(events.columns[2], { name: 'ROWID', ordinal: 2, nativeType: 'ROWID', logicalType: 'text', nullable: false, editable: false, generated: true, identity: false })

    const err = await catalog.describe({ namespace: [schema], name: 'S5_ERR' }, signal)
    assert.equal(err.foreignKeys.length, 1)
    assert.deepEqual(err.foreignKeys[0], { name: err.foreignKeys[0]?.name ?? '', columns: ['PID'], references: { namespace: [schema], table: 'S5_REF', columns: ['ID'] }, onDelete: 'CASCADE' })
    assert.deepEqual(err.checkConstraints.map((check) => check.expression), ['n > 0'], 'the NOT NULL condition is not a check constraint; SEARCH_CONDITION_VC keeps the source text')
    await assert.rejects(() => catalog.describe({ namespace: [schema], name: 'S5_GHOST' }, signal), (error: unknown) => (error as DriverError).kind === 'not-found')

    // A synonym describes its base object through the chain.
    const viaSynonym = await catalog.describe({ namespace: [schema], name: 'S5_SYN2' }, signal)
    assert.deepEqual(viaSynonym.ref, { namespace: [schema], name: 'S5_TYPES', kind: 'table' })
    assert.equal(viaSynonym.comment, 'types table')
    // DDL for a sequence, a trigger and a type; a routine's source for a package body and an overload.
    assert.match(await catalog.ddl!({ namespace: [schema], name: 'S5_SEQ' }, signal), new RegExp(`CREATE SEQUENCE\\s+"${schema}"\\."S5_SEQ"`))
    assert.match(await catalog.ddl!({ namespace: [schema], name: 'S5_TRG' }, signal), new RegExp(`CREATE OR REPLACE (?:EDITIONABLE )?TRIGGER "${schema}"\\."S5_TRG"`))
    const body = await catalog.routineSource!({ namespace: [schema], name: 'S5_PKG', kind: 'package-body' }, signal!)
    assert.equal(body.ref.kind, 'package-body')
    assert.match(body.source, /PACKAGE BODY s5_pkg/)
    const spec = await catalog.routineSource!({ namespace: [schema], name: 'S5_PKG' }, signal)
    assert.equal(spec.ref.kind, 'package')
    assert.match(spec.source, /PACKAGE s5_pkg AS/)
    // A routine's source by `name(signature)`: standalone PL/SQL has no overloads (the second CREATE OR REPLACE
    // replaced the first), so the one surviving signature is (number); an unknown signature names the candidates.
    const bySignature = await catalog.routineSource!({ namespace: [schema], name: 's5_func(number)' }, signal)
    assert.deepEqual(bySignature.ref, { namespace: [schema], name: 'S5_FUNC', kind: 'function' })
    assert.match(bySignature.source, /RETURN p;/)
    await assert.rejects(() => catalog.routineSource!({ namespace: [schema], name: 'S5_FUNC(DATE)' }, signal), (error: unknown) => (error as DriverError).kind === 'not-found' && /candidates: S5_FUNC\(number\)/.test((error as DriverError).message))
    const routines = await catalog.routines!([schema], {}, signal)
    assert.deepEqual(routines.filter((routine) => routine.name === 'S5_FUNC').map((routine) => [routine.kind, routine.signature]), [['function', '(number)']])
    assert.deepEqual(routines.filter((routine) => routine.name === 'S5_PROC').map((routine) => [routine.kind, routine.signature]), [['procedure', '(number)']])
    const hits = await catalog.search!('s5_syn', [schema], 20, {}, signal)
    assert.deepEqual(hits.map((hit) => hit.kind), ['synonym', 'synonym'])
    assert.deepEqual((await catalog.search!('S5', [schema], 1, { kinds: ['sequence'] }, signal)).map((hit) => hit.name), ['S5_SEQ'], 'the kind filter runs before ROWNUM: other matching object kinds cannot starve the sequence')
  } finally { await session.close().catch(() => undefined) }
})

s5Test('ROWID identity: a heap table without a primary key is edited by its ROWID (read, update, delete)', async () => {
  const session = await connect()
  try {
    const schema = (await session.facets.catalog!.namespaces(SIGNAL())).find((entry) => entry.isDefault === true)!.path[0]!
    const description: ObjectDescription = await session.facets.catalog!.describe({ namespace: [schema], name: 'S5_HEAP' }, SIGNAL())
    assert.deepEqual(description.rowIdentity, { kind: 'rowid', columns: ['ROWID'] })
    const read = rowsOf(await exec(session, 'SELECT rowid, name, n FROM s5_heap ORDER BY n'))
    const firstRowid = cellText(read.rows[0]![0])
    assert.match(firstRowid, /^[A-Za-z0-9+\/]{18}$/, firstRowid)
    const byName = new Map(description.columns.map((column) => [column.name, column]))
    assert.equal(byName.get('NAME')?.editable, true)
    const plan = await session.facets.edit!.build({
      table: { namespace: [schema], name: 'S5_HEAP' }, columns: description.columns, rowIdentity: description.rowIdentity,
      operation: { kind: 'update', key: { ROWID: { kind: 'text', value: firstRowid } }, values: { NAME: { kind: 'text', value: 'renamed' } }, expected: { NAME: { kind: 'text', value: 'first' } } },
    })
    assert.equal(plan.statements[0]?.sql, `UPDATE "${schema}"."S5_HEAP" SET "NAME" = :1 WHERE "ROWID" = :2 AND "NAME" = :3`)
    const updated = statusOf(await session.execute({ sql: plan.statements[0]!.sql, params: plan.statements[0]!.params, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: SIGNAL() }))
    assert.equal(updated.affectedRows, 1)
    assert.deepEqual(rowsOf(await exec(session, 'SELECT name FROM s5_heap WHERE rowid = :1', { params: [{ kind: 'text', value: firstRowid }] })).rows[0], [{ kind: 'text', value: 'renamed' }])
    const remove = await session.facets.edit!.build({
      table: { namespace: [schema], name: 'S5_HEAP' }, columns: description.columns, rowIdentity: description.rowIdentity,
      operation: { kind: 'delete', key: { ROWID: { kind: 'text', value: firstRowid } } },
    })
    assert.equal(statusOf(await session.execute({ sql: remove.statements[0]!.sql, params: remove.statements[0]!.params, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: SIGNAL() })).affectedRows, 1)
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT COUNT(*) AS c FROM s5_heap')).rows[0]![0]), '1')
    await exec(session, "INSERT INTO s5_heap VALUES ('first', 1)")
  } finally { await session.close().catch(() => undefined) }
})

s5Test('plans: estimated and actual plans normalize with owners known; a bare name shared across schemas is refused as DC-PLAN-AMBIGUOUS', async () => {
  const session = await connect()
  try {
    const planner = session.facets.planner!
    const signal = SIGNAL()
    const estimated = await planner.explain('SELECT t.id, r.u FROM s5_types t JOIN s5_ref r ON r.id = t.ni WHERE t.n > 1', { analyze: false, signal })
    assert.equal(estimated.format, 'text')
    assert.ok(estimated.tree?.nodes.some((node) => /TABLE ACCESS/.test(node.operation)), estimated.text)
    assert.ok(estimated.tree!.tables.some((table) => table.name === 'S5_TYPES'))
    assert.ok(estimated.summary?.totalCost !== undefined)
    const actual = await planner.explain('SELECT COUNT(*) AS c FROM s5_ref', { analyze: true, signal })
    assert.ok(actual.tree?.nodes.some((node) => node.actualRows !== undefined), actual.text)
    assert.match(actual.summary?.text ?? '', /Actual plan/)
    // FOR UPDATE is refused by the Host's gate, not by the driver: the driver explains it like any read.
    const locking = await planner.explain('SELECT * FROM s5_ref WHERE id = 1 FOR UPDATE', { analyze: false, signal })
    assert.match(locking.text, /FOR UPDATE/)
    // A bare object name shared by two schemas cannot be told apart in DBMS_XPLAN output.
    const schema = (await session.facets.catalog!.namespaces(signal)).find((entry) => entry.isDefault === true)!.path[0]!
    const otherSchema = `DC_S5_OTHER_${Date.now().toString(36).toUpperCase()}`.slice(0, 30)
    const created = await exec(session, `CREATE USER ${otherSchema} IDENTIFIED BY "S5-Other-Passw0d"`).then(() => true, () => false)
    if (!created) {
      assert.ok(true, 'CREATE USER is not granted to this account: the ambiguity check is covered by the unit tests')
      return
    }
    try {
      await exec(session, `GRANT CREATE SESSION TO ${otherSchema}`)
      await exec(session, `CREATE TABLE ${otherSchema}.S5_REF (id NUMBER PRIMARY KEY)`)
      await assert.rejects(() => planner.explain(`SELECT * FROM ${schema}.S5_REF a JOIN ${otherSchema}.S5_REF b ON a.id = b.id`, { analyze: false, signal }),
        (error: unknown) => (error as DriverError).driverCode === 'DC-PLAN-AMBIGUOUS' && (error as DriverError).kind === 'data' && /\(S5_REF\)/.test((error as DriverError).message))
      // The same name in one schema (a self join) is fine.
      const self = await planner.explain('SELECT * FROM s5_ref a JOIN s5_ref b ON a.id = b.id', { analyze: false, signal })
      assert.ok(self.tree !== undefined)
    } finally {
      await exec(session, `DROP USER ${otherSchema} CASCADE`).catch(() => undefined)
    }
  } finally { await session.close().catch(() => undefined) }
})

s5Test('setNamespace switches CURRENT_SCHEMA on the live session; a lower-case schema is retried as the dictionary spells it', async () => {
  const { runtime } = await oracleRuntime()
  const parsed = target!.parsed
  const user = decodeURIComponent(parsed.username)
  const session = await connect()
  try {
    const before = cellText(rowsOf(await exec(session, "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS cs FROM dual")).rows[0]![0])
    assert.equal(before, user.toUpperCase())
    await session.setNamespace!([user.toLowerCase()], SIGNAL())
    const after = cellText(rowsOf(await exec(session, "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS cs FROM dual")).rows[0]![0])
    assert.equal(after, user.toUpperCase())
    const defaultNamespace = (await session.facets.catalog!.namespaces(SIGNAL())).find((entry) => entry.isDefault === true)
    assert.deepEqual(defaultNamespace?.path, [user.toUpperCase()])
    await assert.rejects(() => session.setNamespace!(['S5_NO_SUCH_SCHEMA'], SIGNAL()), (error: unknown) => runtime.classifyError(error).kind === 'not-found')
    // ping and reset keep the session usable.
    await session.ping!(SIGNAL())
    await session.facets.transaction!.begin(SIGNAL())
    await exec(session, 'INSERT INTO s5_acct VALUES (7, 7)')
    await session.reset!(SIGNAL())
    assert.deepEqual(await session.facets.transaction!.status(), { state: 'ended', disposition: 'rolled-back' })
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT COUNT(*) AS c FROM s5_acct WHERE id = 7')).rows[0]![0]), '0', 'reset rolled the open transaction back')
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT 1 AS ok FROM dual')).rows[0]![0]), '1')
  } finally { await session.close().catch(() => undefined) }
})

s5Test('continuation: five rows in three batches through one cursor, then the same session runs the next statement', async () => {
  const session = await connect()
  try {
    const sql = 'SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 5 ORDER BY LEVEL'
    const collected: string[] = []
    const first = rowsOf(await session.execute({ sql, maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: SIGNAL() }))
    assert.equal(first.hasMore, true)
    collected.push(...first.rows.map((row) => cellText(row[0])))
    let hasMore: boolean = first.hasMore
    while (hasMore) {
      const chunk = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL() })
      collected.push(...chunk.rows.map((row) => cellText(row[0])))
      hasMore = chunk.hasMore
    }
    assert.deepEqual(collected, ['1', '2', '3', '4', '5'])
    assert.equal(cellText(rowsOf(await exec(session, 'SELECT 2 AS n FROM dual')).rows[0]![0]), '2')
  } finally { await session.close().catch(() => undefined) }
})

s5Test('regressions: Host-split procedures, functions, packages and triggers with named END labels are valid', async () => {
  const session = await connect()
  try {
    const sources = [
      'CREATE OR REPLACE PROCEDURE s5_named_proc IS BEGIN NULL; END s5_named_proc;',
      'CREATE OR REPLACE FUNCTION s5_named_func RETURN NUMBER IS BEGIN RETURN 42; END s5_named_func;',
      'CREATE OR REPLACE PACKAGE s5_named_pkg AS FUNCTION f RETURN NUMBER; END s5_named_pkg;',
      'CREATE OR REPLACE PACKAGE BODY s5_named_pkg AS FUNCTION f RETURN NUMBER IS BEGIN RETURN 7; END f; END s5_named_pkg;',
      'CREATE OR REPLACE TRIGGER s5_named_trg BEFORE INSERT ON s5_acct FOR EACH ROW BEGIN NULL; END s5_named_trg;',
    ]
    for (const source of sources) {
      const slices = splitSqlBoundaries(source, oracleManifest.products[0]!.authoring)
      assert.equal(slices.length, 1)
      assert.equal(slices[0]!.sql.endsWith(';'), false, 'the Host splitter removes the trailing semicolon')
      await exec(session, slices[0]!.sql)
    }
    const status = rowsOf(await exec(session, "SELECT object_type, object_name, status FROM user_objects WHERE object_name LIKE 'S5\\_NAMED\\_%' ESCAPE '\\'"))
    const states = new Map(status.rows.map((row) => [`${cellText(row[0])}:${cellText(row[1])}`, cellText(row[2])]))
    assert.equal(states.get('PROCEDURE:S5_NAMED_PROC'), 'VALID')
    assert.equal(states.get('FUNCTION:S5_NAMED_FUNC'), 'VALID')
    assert.equal(states.get('PACKAGE:S5_NAMED_PKG'), 'VALID')
    assert.equal(states.get('PACKAGE BODY:S5_NAMED_PKG'), 'VALID')
    assert.equal(states.get('TRIGGER:S5_NAMED_TRG'), 'VALID')
    const called = rowsOf(await exec(session, 'SELECT s5_named_func() AS fn, s5_named_pkg.f() AS pkg FROM dual'))
    assert.deepEqual(called.rows[0]!.map(cellText), ['42', '7'])
  } finally {
    for (const sql of ['DROP TRIGGER s5_named_trg', 'DROP PACKAGE s5_named_pkg', 'DROP FUNCTION s5_named_func', 'DROP PROCEDURE s5_named_proc']) {
      await exec(session, sql).catch(() => undefined)
    }
    await session.close().catch(() => undefined)
  }
})

s5Test('regressions: valid NUMBER scales, nanosecond intervals and Oracle IEEE literals round-trip', async () => {
  const session = await connect()
  try {
    await exec(session, 'DROP TABLE s5_reg_types').catch(() => undefined)
    await exec(session, 'CREATE TABLE s5_reg_types (n45 NUMBER(4,5), nneg NUMBER(10,-2), iv INTERVAL DAY TO SECOND(9), bf BINARY_FLOAT, bd BINARY_DOUBLE, CONSTRAINT s5_reg_comp_chk CHECK (n45 > 0 AND nneg IS NOT NULL))')
    await exec(session, "INSERT INTO s5_reg_types VALUES (0.00001, 1200, INTERVAL '0 00:00:59.999999999' DAY TO SECOND(9), BINARY_FLOAT_NAN, -BINARY_DOUBLE_INFINITY)")
    const result = rowsOf(await exec(session, 'SELECT * FROM s5_reg_types'))
    const column = (name: string) => result.columns.find((entry) => entry.name === name)!
    assert.deepEqual([column('N45').nativeType, column('N45').precision, column('N45').scale], ['NUMBER(4,5)', 4, 5])
    assert.deepEqual([column('NNEG').nativeType, column('NNEG').precision, column('NNEG').scale], ['NUMBER(10,-2)', 10, -2])
    const cell = (name: string) => result.rows[0]![result.columns.findIndex((entry) => entry.name === name)]!
    const n45 = cell('N45')
    assert.equal(n45.kind, 'decimal')
    assert.equal(n45.kind === 'decimal' ? n45.scale : undefined, 5)
    assert.equal(Number(cellText(n45)), 0.00001)
    const nneg = cell('NNEG')
    assert.equal(nneg.kind, 'decimal')
    assert.equal(nneg.kind === 'decimal' ? nneg.scale : undefined, undefined, 'negative scale is not a valid CellValue decimal scale')
    assert.equal(Number(cellText(nneg)), 1200)
    assert.deepEqual(cell('IV'), { kind: 'temporal', subtype: 'interval', value: '00:00:59.999999999' })
    assert.deepEqual(cell('BF'), { kind: 'float-special', value: 'NaN' })
    assert.deepEqual(cell('BD'), { kind: 'float-special', value: '-Infinity' })
    const schema = (await session.facets.catalog!.namespaces(SIGNAL())).find((entry) => entry.isDefault)!.path[0]!
    const described = await session.facets.catalog!.describe({ namespace: [schema], name: 'S5_REG_TYPES' }, SIGNAL())
    const composite = described.checkConstraints.find((check) => check.name === 'S5_REG_COMP_CHK')
    assert.ok(composite, JSON.stringify(described.checkConstraints))
    assert.match(composite.expression, /n45/i)
    assert.match(composite.expression, /nneg/i)

    const floatColumn = { name: 'F', ordinal: 0, nativeType: 'BINARY_FLOAT', logicalType: 'number' as const, nullable: true, editable: true, generated: false, identity: false }
    const literalSql = `SELECT ${oracleDialect.literal({ kind: 'float-special', value: 'NaN' })} AS nd, `
      + `${oracleDialect.literal({ kind: 'float-special', value: 'Infinity' }, floatColumn)} AS fi, `
      + `${oracleDialect.literal({ kind: 'float-special', value: '-Infinity' })} AS di FROM dual`
    const literals = rowsOf(await exec(session, literalSql))
    assert.deepEqual(literals.rows[0], [
      { kind: 'float-special', value: 'NaN' },
      { kind: 'float-special', value: 'Infinity' },
      { kind: 'float-special', value: '-Infinity' },
    ])
  } finally {
    await exec(session, 'DROP TABLE s5_reg_types').catch(() => undefined)
    await session.close().catch(() => undefined)
  }
})

s5Test('regressions: multi-row edit batch and per-request timeout take effect on real Oracle', async () => {
  const session = await connect()
  let timeoutSession: Session | undefined
  try {
    const schema = (await session.facets.catalog!.namespaces(SIGNAL())).find((entry) => entry.isDefault === true)!.path[0]!
    const described = await session.facets.catalog!.describe({ namespace: [schema], name: 'S5_HEAP' }, SIGNAL())
    const insert = (name: string, n: string) => ({
      table: { namespace: [schema], name: 'S5_HEAP' }, columns: described.columns, rowIdentity: described.rowIdentity,
      operation: { kind: 'insert' as const, values: { NAME: { kind: 'text' as const, value: name }, N: { kind: 'decimal' as const, value: n } } },
    })
    const batch = await session.facets.edit!.buildBatch!([insert('batch-a', '10'), insert('batch-b', '11')])
    assert.equal(batch.statements[0]?.sql, `INSERT INTO "${schema}"."S5_HEAP" ("NAME", "N") VALUES (:1, :2), (:3, :4)`)
    assert.equal(batch.statements[0]?.params?.length, 4)
    const inserted = statusOf(await exec(session, batch.statements[0]!.sql, { params: batch.statements[0]!.params }))
    assert.equal(inserted.affectedRows, 2)
    assert.equal(cellText(rowsOf(await exec(session, "SELECT COUNT(*) AS c FROM s5_heap WHERE name LIKE 'batch-%'")).rows[0]![0]), '2')
    await exec(session, "DELETE FROM s5_heap WHERE name LIKE 'batch-%'")

    timeoutSession = await connect([], { timeouts: { connectMs: 20_000, statementMs: 5_000 } })
    const timedOut = await failure(exec(timeoutSession, 'BEGIN DBMS_SESSION.SLEEP(2); END;', { timeoutMs: 300 }))
    assert.equal(timedOut.kind, 'timeout')
    assert.equal(timedOut.driverCode, 'NJS-123')
    assert.equal(timedOut.retryable, true)
    assert.equal(cellText(rowsOf(await exec(timeoutSession, 'SELECT 1 AS ok FROM dual')).rows[0]![0]), '1', 'the connection default was restored after the per-request timeout')
  } finally {
    await exec(session, "DELETE FROM s5_heap WHERE name LIKE 'batch-%'").catch(() => undefined)
    if (timeoutSession !== undefined) await timeoutSession.close().catch(() => undefined)
    await session.close().catch(() => undefined)
  }
})

s5Test('cleanup drops the S5_ fixtures', async () => {
  const session = await connect()
  try {
    await dropFixtures(session)
    const left = rowsOf(await exec(session, "SELECT COUNT(*) AS c FROM user_objects WHERE object_name LIKE 'S5\\_%' ESCAPE '\\'"))
    assert.equal(cellText(left.rows[0]![0]), '0')
  } finally { await session.close().catch(() => undefined) }
})
