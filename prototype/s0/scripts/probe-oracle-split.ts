// Splits a few Oracle texts the way the adapter will, and prints oracledb's fetch-as-string type list.
import { analyzeSql } from '../../../src/host/domain/sql-risk.ts'

const texts = [
  'SELECT 1 FROM dual;',
  "SELECT 'a; b' AS v FROM dual",
  'BEGIN\n  NULL;\nEND;\n/\nSELECT 2 FROM dual',
  "SELECT q'[a; b]' AS v FROM dual",
  "SELECT 'C:\\'; DROP TABLE t; SELECT 'a' --' FROM dual",
  'CREATE PROCEDURE p IS BEGIN NULL; END;',
]
for (const text of texts) {
  const statements = analyzeSql(text, 'oracle', { stringEscapes: 'standard' })
  console.log(JSON.stringify(text), '=>', statements.length, statements.map((s) => `${JSON.stringify(s.rawSql)}:${s.categories.join('|')}`))
}
