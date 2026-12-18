// Throwaway probe: how does cancellation work with node-oracledb Thin (same connection break vs second connection)?
import oracledb from 'oracledb'

const credentials = { user: 'dc', password: 'dc', connectionString: '127.0.0.1:1521/FREEPDB1' }
const sleep = 'BEGIN DBMS_SESSION.SLEEP(5); END;'

async function trial(label, breaker) {
  const victim = await oracledb.getConnection(credentials)
  const startedAt = Date.now()
  const running = victim.execute(sleep).then(
    () => ({ ok: true, ms: Date.now() - startedAt }),
    (error) => ({ ok: false, ms: Date.now() - startedAt, message: error.message, code: error.code }),
  )
  await new Promise((resolve) => setTimeout(resolve, 300))
  let breakResult = 'n/a'
  try {
    await breaker(victim)
    breakResult = 'break() resolved'
  } catch (error) {
    breakResult = `break() failed ${error.message}`
  }
  const result = await running
  console.log(`${label}: ${breakResult}; statement →`, JSON.stringify(result))
  await victim.close().catch(() => {})
}

await trial('victim.break() on the same connection', (victim) => victim.break())

{
  const killer = await oracledb.getConnection(credentials)
  await trial('killer.break() on a second connection', () => killer.break())
  await killer.close().catch(() => {})
}

// fetchInfo vs fetchAsString
const conn = await oracledb.getConnection(credentials)
console.log('default:', (await conn.execute('SELECT 9007199254740993 AS big FROM dual')).rows[0])
console.log('fetchInfo STRING:', (await conn.execute('SELECT 9007199254740993 AS big FROM dual', [], { fetchInfo: { BIG: { type: oracledb.STRING } } })).rows[0])
console.log('execute fetchAsString option:', (await conn.execute('SELECT 9007199254740993 AS big FROM dual', [], { fetchAsString: [oracledb.NUMBER] })).rows[0])
await conn.close()
const conn2 = await oracledb.getConnection({ ...credentials, fetchAsString: [oracledb.NUMBER] })
console.log('connection-level fetchAsString:', (await conn2.execute('SELECT 9007199254740993 AS big, 1.5 AS dec FROM dual')).rows[0])
await conn2.close()
