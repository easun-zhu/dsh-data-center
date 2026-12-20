import oracledb from 'oracledb'
const conn = await oracledb.getConnection({ user: 'dc', password: 'dc', connectionString: '127.0.0.1:1521/FREEPDB1' })
const r = await conn.execute('SELECT product, version FROM product_component_version', [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
console.log(JSON.stringify(r.rows))
for (const sql of ['SELECT banner FROM v$version WHERE ROWNUM <= 2', "SELECT t.plan_table_output FROM TABLE(dbms_xplan.display_cursor(NULL, NULL, 'ALLSTATS LAST')) t"]) {
  try { const x = await conn.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT }); console.log(sql.slice(0, 40), '=>', JSON.stringify(x.metaData.map((m) => m.name)), x.rows.length) } catch (e) { console.log(sql.slice(0, 40), 'ERR', e.code) }
}
await conn.close()
