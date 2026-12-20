import oracledb from 'oracledb'
oracledb.fetchAsString = [oracledb.DATE, oracledb.NUMBER, oracledb.CLOB]
oracledb.fetchAsBuffer = [oracledb.BLOB]
const conn = await oracledb.getConnection({ user: 'dc', password: 'dc', connectionString: '127.0.0.1:1521/FREEPDB1' })
await conn.execute("ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'")
const r = await conn.execute("SELECT TO_DATE('2026-12-19','YYYY-MM-DD') AS d, SYSTIMESTAMP AS ts, 1.5 AS n FROM dual", [], { outFormat: oracledb.OUT_FORMAT_OBJECT, extendedMetaData: true })
const row = r.rows[0]
console.log(JSON.stringify(r.rows), r.metaData.map((m) => `${m.name}:${m.dbTypeName}`))
console.log('d instanceof Date', row.D instanceof Date, Object.prototype.toString.call(row.D), 'local getters', row.D.getFullYear(), row.D.getMonth(), row.D.getDate())
try { await conn.execute('SELECT COUNT(*) FROM v$session', []); console.log('v$session OK') } catch (e) { console.log('v$session', e.code, e.message.split('\n')[0]) }
await conn.close()
