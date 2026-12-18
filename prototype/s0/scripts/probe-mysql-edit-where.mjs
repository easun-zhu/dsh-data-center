// Probe: which equality in an optimistic WHERE fails on MySQL 8.4 for a row read through mysql2's
// binary protocol and bound back as parameters? Run with the Electron-free system node.
import mysql from 'mysql2/promise'

const conn = await mysql.createConnection({ host: '127.0.0.1', port: 3308, user: 'root', password: 'root', ssl: { rejectUnauthorized: false }, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, rowsAsArray: true })
await conn.query('CREATE DATABASE IF NOT EXISTS dc_probe_edit')
await conn.query('USE dc_probe_edit')
await conn.query('DROP TABLE IF EXISTS dc_probe_edit.items')
await conn.query(`CREATE TABLE dc_probe_edit.items (
  id INT NOT NULL AUTO_INCREMENT, code VARCHAR(20) NOT NULL, blob_col VARBINARY(64) NULL, doc JSON NULL, amount DECIMAL(10,2) NULL, created DATETIME NULL,
  PRIMARY KEY (id), UNIQUE KEY ux_code_prefix (code(5))) ENGINE=InnoDB`)
await conn.query(`INSERT INTO dc_probe_edit.items (code, blob_col, doc, amount, created) VALUES ('abcdef', X'0AFF', '{"k": 1}', 12.50, '2024-01-02 03:04:05')`)
const [rows] = await conn.query({ sql: 'SELECT * FROM dc_probe_edit.items', rowsAsArray: true })
console.log('row', rows[0])
const r = rows[0]
const probes = [
  ['id = ?', [r[0]]],
  ['code = ?', [r[1]]],
  ['blob_col = ?', [Buffer.from(r[2].slice(4), 'hex')]],
  ['blob_col = ?', [r[2]]],
  ['doc = ?', [r[3]]],
  ['doc = CAST(? AS JSON)', [r[3]]],
  ['doc = CONVERT(? USING utf8mb4)', [r[3]]],
  ['amount = ?', [r[4]]],
  ['created = ?', [r[5]]],
]
for (const [where, params] of probes) {
  try {
    const [res] = await conn.execute(`SELECT COUNT(*) AS n FROM dc_probe_edit.items WHERE ${where}`, params)
    console.log(where.padEnd(32), '→', res[0][0])
  } catch (error) {
    console.log(where.padEnd(32), '→ error', error.message)
  }
}
// How does the server see the param types when sent through execute()?
const [types] = await conn.execute('SELECT typeof(?) AS t1, typeof(?) AS t2', ['{"k":1}', 5]).catch((e) => [[{ t1: 'err', t2: e.message }]])
console.log('typeof', types)
await conn.query('DROP DATABASE dc_probe_edit')
await conn.end()
