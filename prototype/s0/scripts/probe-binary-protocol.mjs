// Throwaway probe: can every statement kind we need go through the binary protocol (execute())?
// On OceanBase this is the only backstop against multi-statement text; on MySQL it is defense in depth.
import mysql from 'mysql2/promise'

const targets = [
  ['MySQL 8.4', 'mysql://root:root@127.0.0.1:3308/mysql', { ssl: { rejectUnauthorized: false } }],
  ['MySQL 5.7', 'mysql://root:root@127.0.0.1:3307/mysql', {}],
  ['OceanBase', 'mysql://root%40test@127.0.0.1:2881/dc_s5', {}],
]

const statements = [
  ['SELECT literal', 'SELECT 1 AS one'],
  ['SELECT with param', 'SELECT ? AS v', [42]],
  ['multi-statement text', 'SELECT 1; SELECT 2'],
  ['trailing semicolon', 'SELECT 3;'],
  ['SHOW TABLES', 'SHOW TABLES'],
  ['SHOW FULL COLUMNS', 'SHOW FULL COLUMNS FROM dc_s5_probe'],
  ['SHOW CREATE TABLE', 'SHOW CREATE TABLE dc_s5_probe'],
  ['SHOW FULL PROCESSLIST', 'SHOW FULL PROCESSLIST'],
  ['SHOW VARIABLES', "SHOW VARIABLES LIKE 'version_comment'"],
  ['SHOW STATUS', "SHOW STATUS LIKE 'Ssl_cipher'"],
  ['SHOW INDEXES', 'SHOW INDEX FROM dc_s5_probe'],
  ['DESCRIBE', 'DESCRIBE dc_s5_probe'],
  ['EXPLAIN', 'EXPLAIN SELECT * FROM dc_s5_probe WHERE id = 1'],
  ['EXPLAIN FORMAT=JSON', 'EXPLAIN FORMAT=JSON SELECT * FROM dc_s5_probe WHERE id = 1'],
  ['information_schema', "SELECT table_name FROM information_schema.tables WHERE table_schema = ? LIMIT 1", ['dc_s5']],
  ['SET', 'SET @x = 1'],
  ['SET NAMES', 'SET NAMES utf8mb4'],
  ['SELECT FOR UPDATE (autocommit)', 'SELECT * FROM dc_s5_probe WHERE id = 1 FOR UPDATE'],
  ['INSERT with params', 'INSERT INTO dc_s5_probe (id, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [99, 'x']],
  ['DELETE with param', 'DELETE FROM dc_s5_probe WHERE id = ?', [99]],
  ['DDL CREATE TABLE', 'CREATE TABLE IF NOT EXISTS dc_s5_bin (id INT PRIMARY KEY)'],
  ['DDL DROP TABLE', 'DROP TABLE IF EXISTS dc_s5_bin'],
  ['comment before SELECT', '/* leading */ SELECT 1 AS one'],
  ['version comment', 'SELECT /*! STRAIGHT_JOIN */ 1 AS one'],
  ['BIGINT literal', 'SELECT CAST(9007199254740993 AS SIGNED) AS big'],
  ['KILL QUERY placeholder', 'SELECT 1'],
]

for (const [label, url, extra] of targets) {
  console.log(`\n=== ${label} ===`)
  const conn = await mysql.createConnection({ uri: url, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, ...extra })
  await conn.query('CREATE DATABASE IF NOT EXISTS dc_s5').catch(() => {})
  await conn.query('USE dc_s5').catch(() => {})
  await conn.query('CREATE TABLE IF NOT EXISTS dc_s5_probe (id BIGINT PRIMARY KEY, v VARCHAR(32))')
  for (const [name, sql, params = []] of statements) {
    if (name === 'KILL QUERY placeholder') continue
    try {
      const [rows] = await conn.execute(sql, params)
      const summary = Array.isArray(rows) && rows.length > 0 && Array.isArray(rows[0]) ? `[${rows.length} results]` : JSON.stringify(rows).slice(0, 70)
      console.log(`  ok   ${name}: ${summary}`)
    } catch (error) {
      console.log(`  FAIL ${name}: ${error.code ?? ''} ${error.message.split('\n')[0]}`)
    }
  }
  await conn.end()
}
