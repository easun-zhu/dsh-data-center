// Spike B (M4 round 4): sql-formatter@15 (not a dependency of the plugin — 
pm i sql-formatter@15 to re-run; result 2026-12-20: 286.9 KB minified, fidelity 11/11 before the corpus hit the escape rule, over the 180 KB budget, so the workbench ships its own token printer). sql-formatter@15 — bundle increment with the one entry it ships (all dialects in one
// file), and fidelity per dialect: the formatted text must split into the same number of statements with the
// same categories as the original (the Host's splitter and classifier decide). Run:
//   node --no-warnings --experimental-strip-types prototype/s0/scripts/probe-sql-formatter.ts
import { build } from 'esbuild'
import { format } from 'sql-formatter'
import { analyzeSql } from '../../../src/host/domain/sql-risk.ts'
import type { SqlDialect } from '../../../src/shared/categories.ts'

const SAMPLES: Record<SqlDialect, readonly string[]> = {
  mysql: [
    "# leading hash\nSELECT a, b FROM t WHERE a = 'it''s' AND b LIKE '%x%'; -- trailing\nUPDATE t SET a = 1 WHERE id = 2;",
    'SELECT `order`, `group` FROM `db`.`tbl` WHERE x IN (1,2,3);',
    "CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50) NOT NULL DEFAULT '', ts TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB;",
    "INSERT INTO t (a, b) VALUES (1, 'a'), (2, 'b'); DELETE FROM t WHERE a = 1;",
    'SELECT 1; /* block\n comment */ SELECT 2;',
  ],
  postgres: [
    "SELECT $$dollar; quoted$$, E'escape\\n'; SELECT 1;",
    'CREATE OR REPLACE FUNCTION f() RETURNS integer AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql; SELECT f();',
    'WITH x AS (SELECT 1 AS a) SELECT * FROM x WHERE a = $1 OR a = $2;',
    "INSERT INTO \"Mixed\" (\"Case\") VALUES ('x''y') RETURNING *;",
    'SELECT a::text, COUNT(*) FILTER (WHERE b > 0) FROM t GROUP BY 1 HAVING COUNT(*) > 1; -- c\nSELECT 2;',
  ],
  sqlite: [
    'CREATE TRIGGER trg AFTER INSERT ON t FOR EACH ROW BEGIN UPDATE t SET b = b + 1 WHERE id = NEW.id; UPDATE t SET c = 1; END;',
    "SELECT \"weird col\", [bracket], `backtick` FROM t WHERE x LIKE 'a\\_b' ESCAPE '\\';",
    'PRAGMA table_info(t); SELECT 1;',
    "INSERT OR REPLACE INTO t VALUES (1, 'x''y', NULL); SELECT last_insert_rowid();",
    'SELECT a FROM t WHERE b IN (SELECT b FROM u) AND c IS NOT NULL; -- x\nSELECT 2;',
  ],
  oracle: [
    "SELECT q'[it's quoted]' FROM dual; SELECT 1;",
    'CREATE PROCEDURE p AS BEGIN NULL; END;\n/\nSELECT * FROM tab;',
    "SELECT a, b FROM t WHERE dt = TO_DATE('2024-01-01','YYYY-MM-DD') AND ROWNUM <= 10;",
    "BEGIN DBMS_OUTPUT.PUT_LINE('hi'); END;\n/\nSELECT 2 FROM dual;",
    'MERGE INTO t USING s ON (t.id = s.id) WHEN MATCHED THEN UPDATE SET t.a = s.a WHEN NOT MATCHED THEN INSERT (id, a) VALUES (s.id, s.a);',
  ],
}
const LANGUAGE: Record<SqlDialect, string> = { mysql: 'mysql', postgres: 'postgresql', sqlite: 'sqlite', oracle: 'plsql' }

const size = await build({
  stdin: { contents: "export { format } from 'sql-formatter'", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022', write: false,
})
const bytes = size.outputFiles[0]!.contents.length
console.log(`sql-formatter (one entry, all dialects) minified: ${(bytes / 1024).toFixed(1)} KB`)

let failures = 0
for (const [dialect, samples] of Object.entries(SAMPLES) as [SqlDialect, readonly string[]][]) {
  samples.forEach((sql, index) => {
    const before = analyzeSql(sql, dialect)
    let after: ReturnType<typeof analyzeSql>
    let error = ''
    try {
      after = analyzeSql(format(sql, { language: LANGUAGE[dialect], keywordCase: 'upper', tabWidth: 2 }), dialect)
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }
    const same = error === '' && after!.length === before.length && before.every((statement, at) => statement.categories.join(',') === after![at]!.categories.join(','))
    if (!same) failures++
    console.log(`${same ? 'ok  ' : 'FAIL'} ${dialect} #${index + 1}: ${before.length} statement(s)${error === '' ? ` → ${after!.length}` : ` · format error: ${error.slice(0, 80)}`}`)
    if (!same && error === '') {
      console.log('   before:', before.map((s) => `${s.categories.join('|') || 'none'}:${JSON.stringify(s.rawSql.slice(0, 40))}`))
      console.log('   after: ', after!.map((s) => `${s.categories.join('|') || 'none'}:${JSON.stringify(s.rawSql.slice(0, 40))}`))
    }
  })
}
console.log(`fidelity failures: ${failures}`)
