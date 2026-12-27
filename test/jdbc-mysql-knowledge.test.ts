/**
 * MySQL knowledge behind JDBC (design §6.7 / §8.1): the native MySQL errors and catalog/session
 * facets are usable by `driver-jdbc` without mysql2. The query-frame adapter maps plain bridge
 * values to what the extracted facet expects and turns a classified bridge reply back into a
 * MySQL-compatible errno.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DriverFault, SidecarReplyError } from '@dsh-data-center/driver-sdk/runtime'
import { kindForMysqlError, errorDetails } from '../packages/driver-mysql/src/knowledge.ts'
import { mysqlFacets, mysqlQueryRunner, type QueryPort } from '../packages/driver-jdbc/src/adapters.ts'
import { classifyJdbcError } from '../packages/driver-jdbc/src/errors.ts'

const signal = new AbortController().signal

test('MySQL error tables stay usable from a JDBC bridge reply: errno can refine the SQLSTATE class', () => {
  assert.equal(kindForMysqlError(1062, '23000', "Duplicate entry 'x' for key 't.PRIMARY'"), 'constraint')
  assert.equal(kindForMysqlError(1054, '42S22', "Unknown column 'nope' in 'field list'"), 'not-found')
  assert.equal(kindForMysqlError(1317, '70100', 'Query execution was interrupted'), 'cancelled')
  assert.equal(kindForMysqlError(1146, '42S02', "Table 'app.t' doesn't exist"), 'not-found')
  assert.equal(kindForMysqlError(99999, '42000', ''), 'syntax', 'a SQLSTATE the shared table knows still classifies an unknown errno')
  assert.deepEqual(errorDetails(1062, "Duplicate entry 'x' for key 't.PRIMARY'"), { constraint: 'PRIMARY', table: 't' })
  const reply = new SidecarReplyError({ message: "Unknown column 'nope' in 'field list'", className: 'SQLSyntaxErrorException', sqlState: '42S22', vendorCode: 1054 })
  const classified = classifyJdbcError(reply, 'mysql')
  assert.equal(classified.kind, 'not-found')
  assert.equal(classified.details?.column, 'nope')
})

test('the MySQL query runner maps bridge plain values and params, and keeps a classified errno on failures', async () => {
  const calls: { sql: string; params: readonly unknown[]; options: unknown }[] = []
  const port: QueryPort = {
    async query(sql, params, options) {
      calls.push({ sql, params, options })
      if (sql.includes('BOOM')) throw new SidecarReplyError({ message: "Unknown column 'nope' in 'field list'", className: 'SQLSyntaxErrorException', sqlState: '42S22', vendorCode: 1054 })
      return {
        columns: ['name', 'n', 'big', 'bytes', 'when'],
        rows: [['x', 2, { $int64: '9007199254740993' }, { $bytes: 'AQI=' }, '2024-01-01']],
      }
    },
  }
  const run = mysqlQueryRunner(port)
  const rows = await run('SELECT things WHERE a = ? AND b = ?', [Buffer.from('ab'), 7], signal)
  assert.deepEqual(rows, [{ name: 'x', n: 2, big: '9007199254740993', bytes: Buffer.from([1, 2]), when: '2024-01-01' }],
    'an int64 beyond the JS safe range stays an exact decimal string instead of rounding')
  assert.deepEqual(calls[0]?.params, [{ $bytes: 'YWI=' }, 7], 'a mysql2 Buffer bind becomes the bridge $bytes tag')
  await assert.rejects(() => run('BOOM', [], signal), (error: unknown) => {
    assert.ok(error instanceof DriverFault)
    assert.equal(error.kind, 'not-found')
    assert.equal((error as DriverFault & { errno?: number }).errno, 1054, 'facet fallbacks read the server errno')
    return true
  })
})

test('MySQL facets over the bridge frame: namespaces use the default database, sessions use the self id and KILL is a command', async () => {
  const calls: { sql: string; params: readonly unknown[]; command: boolean | undefined }[] = []
  const port: QueryPort = {
    async query(sql, params, options) {
      calls.push({ sql, params, command: options?.command })
      if (sql.includes('information_schema.SCHEMATA')) return { columns: ['name'], rows: [['app'], ['other']] }
      if (sql.includes('information_schema.PROCESSLIST')) {
        return {
          columns: ['id', 'user', 'host', 'db', 'command', 'time', 'state', 'info'],
          rows: [[42, 'u', 'h', 'app', 'Sleep', 1, '', null], [43, 'u', 'h', 'app', 'Query', 2, '', 'SELECT 1']],
        }
      }
      if (sql.includes('performance_schema.data_lock_waits')) return { columns: ['waiter', 'blocker'], rows: [[43, 42]] }
      if (sql.startsWith('KILL QUERY 99')) return { columns: [], rows: [] }
      if (sql.startsWith('KILL 99')) return { columns: [], rows: [] }
      throw new Error(`unexpected SQL: ${sql}`)
    },
  }
  const facets = mysqlFacets(port, { defaultDatabase: 'app', selfId: 42 })
  assert.deepEqual(await facets.catalog.namespaces(signal), [{ path: ['app'], isDefault: true }, { path: ['other'] }])
  const sessions = await facets.sessions.list(signal)
  assert.equal(sessions.find((entry) => entry.id === 42)?.self, true)
  assert.deepEqual(sessions.find((entry) => entry.id === 43)?.blockedBy, [42])
  await facets.sessions.kill(99, { mode: 'cancel' }, signal)
  await facets.sessions.kill('99', { mode: 'terminate' }, signal)
  const kills = calls.filter((call) => call.sql.startsWith('KILL '))
  assert.deepEqual(kills.map((call) => call.sql), ['KILL QUERY 99', 'KILL 99'])
  assert.ok(kills.every((call) => call.command === true), 'KILL has no result set: the bridge query frame must run execute(), not executeQuery()')
  await assert.rejects(() => facets.sessions.kill(42, { mode: 'cancel' }, signal), /own session/)
  await assert.rejects(() => facets.sessions.kill(0, { mode: 'cancel' }, signal), /positive integer/)
})
