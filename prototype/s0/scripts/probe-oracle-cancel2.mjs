// Throwaway probe 2: Oracle Thin — break() latency against a heavy SQL statement; exact NUMBER fetch options.
import oracledb from 'oracledb'

const credentials = { user: 'dc', password: 'dc', connectionString: '127.0.0.1:1521/FREEPDB1' }
const heavy = 'SELECT COUNT(*) FROM all_objects a, all_objects b, all_objects c WHERE rownum <= 1000000000'

async function trial(label, breaker, sql) {
  const victim = await oracledb.getConnection(credentials)
  const startedAt = Date.now()
  const running = victim.execute(sql).then(
    (value) => ({ ok: true, ms: Date.now() - startedAt, rows: value.rows }),
    (error) => ({ ok: false, ms: Date.now() - startedAt, message: error.message.split('\n')[0], code: error.code }),
  )
  await new Promise((resolve) => setTimeout(resolve, 300))
  await breaker(victim)
  const result = await running
  console.log(`${label}: statement →`, JSON.stringify(result))
  await victim.close().catch(() => {})
}

// How long does the heavy query take alone?
{
  const conn = await oracledb.getConnection(credentials)
  const startedAt = Date.now()
  await conn.execute(heavy)
  console.log(`heavy query alone: ${Date.now() - startedAt}ms`)
  await conn.close()
}

await trial('heavy SQL, victim.break()', (victim) => victim.break(), heavy)

// Exact NUMBER: global fetchAsString, real NUMBER column, bindAsString.
oracledb.fetchAsString = [oracledb.NUMBER]
const conn = await oracledb.getConnection(credentials)
console.log('global oracledb.fetchAsString literal:', (await conn.execute('SELECT 9007199254740993 AS big FROM dual')).rows[0])
await conn.execute('CREATE TABLE dc_s5_num (n NUMBER, f BINARY_DOUBLE)')
await conn.execute('INSERT INTO dc_s5_num VALUES (9007199254740993, 1.5)')
console.log('global oracledb.fetchAsString column:', (await conn.execute('SELECT n, f FROM dc_s5_num')).rows[0])
console.log('fetchInfo by column:', (await conn.execute('SELECT n, f FROM dc_s5_num', [], { fetchInfo: { N: { type: oracledb.STRING } } })).rows[0])
console.log('to_char:', (await conn.execute('SELECT TO_CHAR(n) AS n FROM dc_s5_num')).rows[0])
await conn.execute('DROP TABLE dc_s5_num PURGE')
await conn.close()
