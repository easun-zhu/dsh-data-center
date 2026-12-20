// Verifies that node-oracledb's Thin mode works under DSH's Electron running as Node (the Host runtime):
// the same modules the Host bundle carries, the same networking the Thin driver uses.
import oracledb from 'oracledb'
const conn = await oracledb.getConnection({ user: 'dc', password: 'dc', connectionString: '127.0.0.1:1521/FREEPDB1' })
const r = await conn.execute("SELECT banner FROM v$version WHERE banner LIKE 'Oracle%'", [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
console.log(JSON.stringify({ electron: process.versions.electron, node: process.versions.node, oracledb: oracledb.versionString, thin: oracledb.thin, banner: r.rows[0].BANNER }))
await conn.close()
