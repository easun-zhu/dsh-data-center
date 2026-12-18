// Throwaway probe: OceanBase accepted "SELECT 1; SELECT 2" with mysql2's multipleStatements off. What controls it?
import mysql from 'mysql2/promise'

const url = process.argv[2] ?? 'mysql://root%40test@127.0.0.1:2881/oceanbase'
const conn = await mysql.createConnection({ uri: url })
const show = async (label, fn) => {
  try {
    const [rows] = await fn()
    console.log(`${label}:`, JSON.stringify(rows).slice(0, 200))
  } catch (error) {
    console.log(`${label}: ERROR ${error.code} ${error.message.split('\n')[0]}`)
  }
}

await show('ob_enable_multi_statement', () => conn.query("SHOW VARIABLES LIKE 'ob_enable_multi_statement'"))
await show('text protocol, multi off, before SET', () => conn.query('SELECT 1 AS a; SELECT 2 AS b'))
await show('binary protocol (execute), before SET', () => conn.execute('SELECT 1 AS a; SELECT 2 AS b'))
await show('SET ob_enable_multi_statement = OFF', () => conn.query('SET ob_enable_multi_statement = OFF'))
await show('ob_enable_multi_statement after', () => conn.query("SHOW VARIABLES LIKE 'ob_enable_multi_statement'"))
await show('text protocol, after SET', () => conn.query('SELECT 1 AS a; SELECT 2 AS b'))
await show('binary protocol, after SET', () => conn.execute('SELECT 1 AS a; SELECT 2 AS b'))
await show('ALTER SYSTEM SET ob_enable_multi_statement = false', () => conn.query('ALTER SYSTEM SET ob_enable_multi_statement = false'))
await show('text protocol, after ALTER SYSTEM', () => conn.query('SELECT 1 AS a; SELECT 2 AS b'))
await show('query a statement with a trailing semicolon', () => conn.query('SELECT 3 AS c;'))
await show('other relevant variables', () => conn.query("SHOW VARIABLES WHERE Variable_name IN ('ob_compatibility_mode','ob_enable_sql_audit','ob_query_timeout','max_allowed_packet','ob_trx_timeout','ob_sql_workarea_percentage')"))
await conn.end()
