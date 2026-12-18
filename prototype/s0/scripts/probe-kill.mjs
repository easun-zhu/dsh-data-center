// Throwaway probe: what exactly does the server return when BENCHMARK() is killed?
import mysql from 'mysql2/promise'

const url = process.argv[2] ?? 'mysql://root:root@127.0.0.1:3307/'
const flags = { supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, ...(url.includes(':3308') ? { ssl: { rejectUnauthorized: false } } : {}) }
const victim = await mysql.createConnection({ uri: url, ...flags })
const killer = await mysql.createConnection({ uri: url, ...flags })

// 1. How long does BENCHMARK take when it is not killed?
const startedPlain = Date.now()
const plain = await victim.query("SELECT BENCHMARK(50000000, MD5('x')) AS z")
console.log('uninterrupted BENCHMARK took', Date.now() - startedPlain, 'ms →', JSON.stringify(plain[0]))

// 2. Killed version with numeric id and with string id.
for (const [label, id] of [['number', Number((await victim.query('SELECT CONNECTION_ID() AS id'))[0][0].id)], ['string', (await victim.query('SELECT CONNECTION_ID() AS id'))[0][0].id]]) {
  const startedAt = Date.now()
  const running = victim.query("SELECT BENCHMARK(50000000, MD5('x')) AS z").then(
    (value) => ({ ok: true, value, ms: Date.now() - startedAt }),
    (error) => ({ ok: false, code: error.code, errno: error.errno, sqlState: error.sqlState, message: error.message, ms: Date.now() - startedAt }),
  )
  await new Promise((resolve) => setTimeout(resolve, 300))
  const killed = await killer.query('KILL QUERY ?', [id]).then(
    () => 'ok',
    (error) => `failed ${error.code} ${error.message}`,
  )
  const result = await running
  console.log(`id as ${label} (${id}): kill=${killed}; outcome=`, JSON.stringify(result))
}

// 3. Same, but through a raw SQL string (no placeholder).
{
  const id = (await victim.query('SELECT CONNECTION_ID() AS id'))[0][0].id
  const startedAt = Date.now()
  const running = victim.query("SELECT BENCHMARK(50000000, MD5('x')) AS z").then(
    (value) => ({ ok: true, value, ms: Date.now() - startedAt }),
    (error) => ({ ok: false, code: error.code, errno: error.errno, message: error.message, ms: Date.now() - startedAt }),
  )
  await new Promise((resolve) => setTimeout(resolve, 300))
  await killer.query(`KILL QUERY ${Number(id)}`)
  console.log('raw KILL QUERY:', JSON.stringify(await running))
}
await victim.end().catch(() => {})
await killer.end()
