/**
 * A stand-in for the Java bridge (test/helpers): the same JSON-lines protocol over stdin / stdout,
 * served by Node, so the JvmManager and the JDBC session can be exercised without a JDK or a real
 * driver. Behaviour is scripted through the environment: `FAKE_BRIDGE_MODE` selects a fault
 * (`exit-on-hello`, `reject-url`, `hang-on-execute`), `FAKE_BRIDGE_LOG` names a file that receives
 * one JSON line per request for assertions about the frames the host sent.
 */
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'

const mode = process.env.FAKE_BRIDGE_MODE ?? ''
const log = process.env.FAKE_BRIDGE_LOG
let cursorRows: number[][] = []
let statementResults: unknown[] = []
let inTransaction = false
let sqlMode = process.env.FAKE_BRIDGE_SQL_MODE ?? 'STRICT_TRANS_TABLES'
const ORACLE_ACTUAL_PLAN = [
  '---------------------------------------------',
  '| Id | Operation | Name | E-Rows | A-Rows | A-Time | Cost (%CPU) |',
  '---------------------------------------------',
  '| 0 | SELECT STATEMENT | | 1 | 1 | 00:00:00.01 | 2 (0) |',
  '---------------------------------------------',
].join('\n')
const OCEANBASE_ORACLE_ESTIMATED_PLAN = [
  '=============================================================',
  '|ID|OPERATOR                 |NAME    |EST.ROWS|EST.TIME(us)|',
  ' -------------------------------------------------------------',
  '|0 |PX COORDINATOR           |        |1       |16          |',
  '|1 |└─TABLE FULL SCAN        |DUAL    |1       |4           |',
  '=============================================================',
  'Outputs & filters:',
  '-------------------------------------',
  '  0 - output([1]), filter(nil), rowset=16',
].join('\n')
const OCEANBASE_ORACLE_ACTUAL_PLAN = [
  '=================================================================================================',
  '|ID|OPERATOR       |NAME|EST.ROWS|EST.TIME(us)|REAL.ROWS|REAL.TIME(us)|IO TIME(us)|CPU TIME(us)|',
  '-------------------------------------------------------------------------------------------------',
  '|0 |TABLE FULL SCAN|DUAL|1       |4           |1        |0            |0          |48          |',
  '=================================================================================================',
  'Outputs & filters:',
  '-------------------------------------',
  '  0 - output([1]), filter(nil), rowset=16',
]

function send(frame: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

function ok(id: number, body: Record<string, unknown>): void { send({ id, ok: true, ...body }) }
function fail(id: number, className: string, message: string, extra: Record<string, unknown> = {}): void { send({ id, ok: false, error: { message, className, ...extra } }) }

const reader = createInterface({ input: process.stdin })
reader.on('line', (line) => {
  if (line.trim() === '') return
  const request = JSON.parse(line) as { id: number; kind: string; [key: string]: unknown }
  if (log !== undefined && log !== '') appendFileSync(log, `${JSON.stringify(request)}\n`)
  const id = request.id
  switch (request.kind) {
    case 'hello': {
      if (mode === 'exit-on-hello') process.exit(3)
      const driverClass = typeof request.driverClass === 'string' ? request.driverClass : 'fake.Driver'
      ok(id, { bridgeVersion: '2', javaVersion: '17.0.13', driverClass, driverVersion: '9.9.9', majorVersion: 9, classes: [driverClass], pid: process.pid })
      return
    }
    case 'acceptsUrl': {
      const url = String(request.url ?? '')
      if (mode === 'reject-url' || url.includes('rejected')) { ok(id, { accepts: false }); return }
      ok(id, { accepts: true })
      return
    }
    case 'open': {
      const url = String(request.url ?? '')
      if (url.includes('bad-host')) { fail(id, 'SQLNonTransientConnectionException', 'Connection refused', { sqlState: '08001', vendorCode: 17002 }); return }
      ok(id, {
        sessionId: request.sessionId, productName: 'FakeDB', productVersion: '1.0', driverName: 'fake-jdbc', driverVersion: '9.9.9',
        autoCommit: true, isolation: 2, readOnly: request.readOnly === true,
      })
      return
    }
    case 'close': ok(id, {}); return
    case 'ping': ok(id, { valid: mode !== 'dead' }); return
    case 'cancel': ok(id, { cancelled: true, found: false }); return
    case 'status': ok(id, { autoCommit: !inTransaction, isolation: 2, readOnly: false, aborted: false }); return
    case 'transaction': {
      if (request.action === 'commit') {
        inTransaction = false
        ok(id, { autoCommit: true, isolation: 2, readOnly: false, aborted: false, outcome: 'commit' })
      } else {
        if (request.action === 'begin') inTransaction = true
        if (request.action === 'rollback') inTransaction = false
        ok(id, { autoCommit: !inTransaction, isolation: 2, readOnly: false, aborted: false })
      }
      return
    }
    case 'execute': {
      if (mode === 'hang-on-execute') return // never answers: the caller must cancel or time out
      const sql = String(request.sql ?? '')
      if (/^\s*SET\b[\s\S]*\bsql_mode\b/i.test(sql)) {
        sqlMode = /NO_BACKSLASH_ESCAPES/i.test(sql)
          ? `${/ANSI_QUOTES/i.test(sql) ? 'ANSI_QUOTES,' : ''}NO_BACKSLASH_ESCAPES`
          : ''
        ok(id, { result: { kind: 'status', affectedRows: 0 }, hasMore: false })
        return
      }
      if (sql.includes('THROW_25P02')) { fail(id, 'PSQLException', 'current transaction is aborted', { sqlState: '25P02', vendorCode: 0 }); return }
      if (sql.includes('THROW_TIMEOUT')) { fail(id, 'MySQLTimeoutException', 'Statement cancelled due to timeout', { sqlState: null, vendorCode: 0 }); return }
      if (sql.includes('SLEEP')) { setTimeout(() => ok(id, { result: null, hasMore: false }), 60_000); return }
      if (sql.includes('SELECT 1 AS n')) { ok(id, { result: { kind: 'rows', columns: [{ name: 'n', nativeType: 'integer', logicalType: 'integer', nullable: false, precision: 32, scale: 0, length: 11 }], rows: [[1]] }, hasMore: false }); return }
      if (sql.includes('UPDATE')) { ok(id, { result: { kind: 'status', affectedRows: 3 }, hasMore: false }); return }
      if (sql.includes('CURSOR')) {
        // 5 rows in pages of maxRows: the remainder is kept as cursor 1 until `fetch` reads the tail.
        const maxRows = Number(request.maxRows)
        const all = [[1], [2], [3], [4], [5]]
        const page = all.slice(0, Math.max(1, maxRows))
        cursorRows = all.slice(Math.max(1, maxRows))
        const more = cursorRows.length > 0 && request.continuable === true
        ok(id, {
          result: { kind: 'rows', columns: [{ name: 'i', nativeType: 'integer', logicalType: 'integer', nullable: false, precision: 32, scale: 0, length: 11 }], rows: page },
          hasMore: cursorRows.length > 0, ...(more ? { cursorId: 1 } : {}),
        })
        return
      }
      if (sql.includes('CALL')) {
        statementResults = [
          { result: { kind: 'rows', columns: [{ name: 'a', nativeType: 'int', logicalType: 'integer', nullable: false, precision: 32, scale: 0, length: 11 }], rows: [[10]] }, hasMore: false },
          { result: { kind: 'status', affectedRows: 1 }, hasMore: false },
          { result: null, outParams: { 2: '42' } },
        ]
        ok(id, { ...(statementResults.shift() as Record<string, unknown>), stmtId: 7 })
        return
      }
      ok(id, { result: { kind: 'rows', columns: [], rows: [] }, hasMore: false })
      return
    }
    case 'fetch': {
      const maxRows = Number(request.maxRows)
      const page = cursorRows.slice(0, Math.max(1, maxRows))
      cursorRows = cursorRows.slice(Math.max(1, maxRows))
      ok(id, { rows: page, hasMore: cursorRows.length > 0 })
      return
    }
    case 'next': {
      const next = (statementResults.shift() ?? { result: null }) as Record<string, unknown>
      ok(id, next)
      return
    }
    case 'cursorClose': ok(id, {}); return
    case 'query': {
      const sql = String(request.sql ?? '')
      const oracleProbe = /\bplan_table\b|\bv\$|\bDBMS_XPLAN\b/i.test(sql)
      if (mode === 'oracle-probe-privilege' && oracleProbe) {
        fail(id, 'SQLException', 'ORA-00942: table or view does not exist', { sqlState: '42000', vendorCode: 942 })
        return
      }
      if (mode === 'oracle-lowercase-schema' && sql === 'ALTER SESSION SET CURRENT_SCHEMA = "hr"') {
        fail(id, 'SQLException', 'ORA-01435: user does not exist', { sqlState: '42000', vendorCode: 1435 })
        return
      }
      if (/SELECT\s+SYS_CONTEXT\('USERENV',\s*'CURRENT_SCHEMA'\)\s+AS\s+schema_name/i.test(sql)) {
        ok(id, { columns: ['SCHEMA_NAME'], rows: [['ALICE']] })
        return
      }
      if (mode === 'mysql-explain-analyze-ok' && /^\s*EXPLAIN\s+ANALYZE\b/i.test(sql)) {
        ok(id, { columns: ['EXPLAIN'], rows: [['-> Table scan on <no tables>']] })
        return
      }
      if (/^\s*EXPLAIN\b(?!\s+(?:PLAN|ANALYZE)\b)/i.test(sql)) {
        ok(id, { columns: ['Query Plan'], rows: [[OCEANBASE_ORACLE_ESTIMATED_PLAN]] })
        return
      }
      if (/SELECT\s+1\s+AS\s+ok\s+FROM\s+plan_table\b/i.test(sql)) {
        ok(id, { columns: ['OK'], rows: [[1]] })
        return
      }
      if (/GATHER_PLAN_STATISTICS/i.test(sql)) {
        ok(id, { columns: ['OK'], rows: [[1]] })
        return
      }
      if (/\bprev_sql_id\b/i.test(sql)) {
        ok(id, { columns: ['SQL_ID', 'CHILD_NUMBER'], rows: [['fake-plan-sql', 0]] })
        return
      }
      if (/\bFROM\s+v\$sql_plan\b/i.test(sql)) {
        ok(id, { columns: ['OBJECT_OWNER', 'OBJECT_NAME'], rows: [] })
        return
      }
      if (/SELECT \* FROM TABLE\(sys\.DBMS_XPLAN\.DISPLAY_CURSOR\(\)\)/i.test(sql)) {
        ok(id, { columns: ['COLUMN_VALUE'], rows: OCEANBASE_ORACLE_ACTUAL_PLAN.map((line) => [line]) })
        return
      }
      if (/DBMS_XPLAN\.DISPLAY_CURSOR/i.test(sql)) {
        ok(id, { columns: ['P'], rows: [[ORACLE_ACTUAL_PLAN]] })
        return
      }
      if (/\bFROM\s+(?:SYS\.)?v\$session\s+WHERE\s+ROWNUM\s*=\s*1\b/i.test(sql)) {
        ok(id, { columns: ['OK'], rows: [[1]] })
        return
      }
      if (/^\s*EXPLAIN\s+ANALYZE\b/i.test(sql)) {
        fail(id, 'SQLSyntaxErrorException', 'You have an error in your SQL syntax near EXPLAIN ANALYZE', { sqlState: '42000', vendorCode: 1064 })
        return
      }
      if (sql.includes('@@sql_mode')) {
        if (mode === 'fail-sql-mode') { fail(id, 'SQLException', 'sql_mode is unavailable'); return }
        ok(id, { columns: ['sql_mode'], rows: [[sqlMode]] })
      }
      else if (sql.includes('pg_catalog')) ok(id, { columns: ['nspname'], rows: [['public'], ['pg_catalog']] })
      else ok(id, { columns: ['version'], rows: [['FakeDB 1.0']] })
      return
    }
    case 'metadata': {
      if (request.op === 'namespaces') { ok(id, { catalogs: ['main'], schemas: { columns: ['TABLE_SCHEM', 'TABLE_CATALOG'], rows: [['public', 'main'], ['audit', 'main']] } }); return }
      if (request.op === 'objects') { ok(id, { columns: ['TABLE_CAT', 'TABLE_SCHEM', 'TABLE_NAME', 'TABLE_TYPE', 'REMARKS'], rows: [['main', 'public', 'users', 'TABLE', null], ['main', 'public', 'v_users', 'VIEW', 'a view']] }); return }
      if (request.op === 'describe') {
        if (request.table === 'missing') { ok(id, { columns: ['ORDINAL_POSITION', 'COLUMN_NAME', 'DATA_TYPE', 'TYPE_NAME', 'COLUMN_SIZE', 'DECIMAL_DIGITS', 'NULLABLE', 'COLUMN_DEF', 'IS_AUTOINCREMENT', 'IS_GENERATEDCOLUMN', 'REMARKS'], rows: [], primaryKey: { columns: ['COLUMN_NAME', 'KEY_SEQ', 'PK_NAME'], rows: [] } }); return }
        ok(id, { columns: ['ORDINAL_POSITION', 'COLUMN_NAME', 'DATA_TYPE', 'TYPE_NAME', 'COLUMN_SIZE', 'DECIMAL_DIGITS', 'NULLABLE', 'COLUMN_DEF', 'IS_AUTOINCREMENT', 'IS_GENERATEDCOLUMN', 'REMARKS'], rows: [[1, 'id', 4, 'int4', 10, 0, 0, null, 'YES', 'NO', null], [2, 'name', 12, 'varchar', 50, 0, 1, null, 'NO', 'NO', 'the name']], primaryKey: { columns: ['COLUMN_NAME', 'KEY_SEQ', 'PK_NAME'], rows: [['id', 1, 'users_pkey']] } }); return }
      ok(id, { procedures: { columns: ['PROCEDURE_CAT', 'PROCEDURE_SCHEM', 'PROCEDURE_NAME', 'PROCEDURE_TYPE', 'REMARKS'], rows: [['main', 'public', 'add_user', 1, null]] }, functions: { columns: ['FUNCTION_CAT', 'FUNCTION_SCHEM', 'FUNCTION_NAME', 'FUNCTION_TYPE', 'REMARKS'], rows: [['main', 'public', 'user_count', 1, null]] } })
      return
    }
    case 'shutdown': ok(id, {}); process.exit(0)
    default: fail(id, 'protocol', `unknown frame kind ${request.kind}`)
  }
})
reader.on('close', () => { process.exit(0) })
