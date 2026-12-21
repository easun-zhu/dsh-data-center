/**
 * The workbench formatter (M4 round 4, D31) re-emits the splitter's tokens, so its fidelity invariant is
 * exact: for every corpus entry the formatted text splits into the same statements with the same categories,
 * and its token stream — whitespace, comments and keyword case aside — is the original's. On top of that a
 * few readable outputs are pinned so the layout rules (one line when it fits, clauses on lines, inline
 * groups, kept comments, `E'…'` glued) do not drift.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { formatSql } from '../../src/client/editor/format.ts'
import { tokenize, type SqlDialect } from '../../src/shared/index.ts'
import { analyzeSql } from '../../src/host/domain/sql-risk.ts'
import { DomainError } from '../../src/shared/index.ts'
import { CORPUS, type Dialect } from '../shared/sql-corpus.ts'

const DIALECT: Record<Dialect, SqlDialect> = { mysql: 'mysql', postgres: 'postgres', sqlite: 'sqlite', oracle: 'oracle' }

/** The tokens that matter to the server: kinds and upper-cased text, comments dropped. */
function signature(sql: string, dialect: SqlDialect, escapes: 'standard' | 'backslash' | undefined): string {
  return tokenize(sql, dialect, escapes ?? 'standard').filter((token) => token.kind !== 'comment').map((token) => `${token.kind}:${token.upper}`).join(' ')
}

test('format: fidelity — statement count, categories and token stream survive formatting (corpus × 3 keyword cases × 3 indents)', () => {
  let formatted = 0
  let refused = 0
  for (const [sql, dialect, escapes] of CORPUS) {
    const before = analyzeSql(sql, DIALECT[dialect], escapes === undefined ? {} : { stringEscapes: escapes })
    for (const keywordCase of ['upper', 'lower', 'preserve'] as const) {
      for (const indent of [2, 4, 'tab'] as const) {
        let after: ReturnType<typeof analyzeSql>
        try {
          const text = formatSql({ sql, dialect: DIALECT[dialect], stringEscapes: escapes }, { keywordCase, indent })
          after = analyzeSql(text, DIALECT[dialect], escapes === undefined ? {} : { stringEscapes: escapes })
          assert.equal(signature(text, DIALECT[dialect], escapes), signature(sql, DIALECT[dialect], escapes), `tokens changed for ${JSON.stringify(sql)} (${keywordCase}/${indent})`)
        } catch (error) {
          // Text with a backslash inside a literal is refused when the escape semantics are unknown — the formatter must refuse it too, not guess.
          assert.ok(error instanceof DomainError && error.code === 'database/split-error' && escapes !== undefined, `${JSON.stringify(sql)}: ${String(error)}`)
          refused++
          continue
        }
        assert.equal(after.length, before.length, `statement count for ${JSON.stringify(sql)}`)
        before.forEach((statement, at) => assert.deepEqual(after[at]!.categories, statement.categories, `categories of ${JSON.stringify(statement.rawSql)}`))
        formatted++
      }
    }
  }
  assert.ok(formatted > 100, `most of the corpus formats (${formatted})`)
  assert.ok(refused < 15, `only the backslash entries are refused (${refused})`)
})

test('format: a statement that fits stays on one line; a long one breaks into clauses with one item per line', () => {
  assert.equal(formatSql({ sql: 'select a,b from t where a=1', dialect: 'postgres' }), 'SELECT a, b FROM t WHERE a = 1')
  assert.equal(formatSql({ sql: 'select a,b from t where a=1', dialect: 'postgres' }, { keywordCase: 'lower' }), 'select a, b from t where a = 1')
  assert.equal(formatSql({ sql: 'select a,b from t where a=1', dialect: 'postgres' }, { keywordCase: 'preserve' }), 'select a, b from t where a = 1')
  const long = formatSql({ sql: "select id, name, amount, created_at, status from orders where status = 'paid' and amount > 100 order by created_at desc", dialect: 'postgres' })
  assert.equal(long, [
    'SELECT',
    '  id,',
    '  name,',
    '  amount,',
    '  created_at,',
    '  status',
    'FROM orders',
    "WHERE status = 'paid' AND amount > 100",
    'ORDER BY created_at DESC',
  ].join('\n'))
  assert.equal(formatSql({ sql: 'select a,b from t where a=1 and b=2 and c=3 and d=4 and e=5 and f=6 and g=7', dialect: 'postgres' }, { indent: 4 }), [
    'SELECT',
    '    a,',
    '    b',
    'FROM t',
    'WHERE a = 1 AND b = 2 AND c = 3 AND d = 4 AND e = 5 AND f = 6 AND g = 7',
  ].join('\n'))
})

test('format: groups — function calls and short lists stay inline, long ones nest; operators and casts keep their spelling', () => {
  const sql = "select count(*), coalesce(name, '') as n, t.id::text, a.b, -1, x in (1, 2, 3), case when a = 1 then 'one' else 'other' end as c from t"
  assert.equal(formatSql({ sql, dialect: 'postgres' }), [
    'SELECT COUNT(*),',
    "  COALESCE(name, '') AS n,",
    '  t.id::text,',
    '  a.b,',
    '  -1,',
    '  x IN (1, 2, 3),',
    "  CASE WHEN a = 1 THEN 'one' ELSE 'other' END AS c",
    'FROM t',
  ].join('\n'))
  const nested = formatSql({ sql: 'select a from t where exists (select 1 from u where u.id = t.id and u.kind = 7 and u.deleted_at is null and u.owner = 3)', dialect: 'postgres' })
  assert.equal(nested, [
    'SELECT a',
    'FROM t',
    'WHERE EXISTS (',
    '  SELECT 1',
    '  FROM u',
    '  WHERE u.id = t.id AND u.kind = 7 AND u.deleted_at IS NULL AND u.owner = 3',
    ')',
  ].join('\n'))
  assert.equal(formatSql({ sql: "select a<=1, b>=2, c<>3, d!=4, e||f, g->'h' from t", dialect: 'postgres' }), "SELECT a <= 1, b >= 2, c <> 3, d != 4, e || f, g -> 'h' FROM t")
})

test('format: statements, blank lines, comments and the SQL*Plus slash keep their places', () => {
  assert.equal(formatSql({ sql: 'select 1;select 2;', dialect: 'postgres' }), 'SELECT 1;\nSELECT 2;')
  // A full-width `；` (U+FF1B) is a terminator to the lexer, and the printer writes it back as `;`.
  assert.equal(formatSql({ sql: 'select 1；select 2；', dialect: 'postgres' }), 'SELECT 1;\nSELECT 2;')
  assert.equal(formatSql({ sql: 'select 1;\n\nselect 2;', dialect: 'postgres' }), 'SELECT 1;\n\nSELECT 2;')
  assert.equal(formatSql({ sql: '-- lead\nselect 1 -- trailing\nwhere x = 1', dialect: 'postgres' }), '-- lead\nSELECT 1  -- trailing\nWHERE x = 1')
  assert.equal(formatSql({ sql: 'select /* inline */ 1; /* own\nline */ select 2', dialect: 'postgres' }), 'SELECT /* inline */ 1;\n/* own\nline */\nSELECT 2')
  assert.equal(formatSql({ sql: 'BEGIN NULL; END;\n/\nSELECT 2 FROM dual', dialect: 'oracle' }), 'BEGIN NULL;\nEND;\n/\nSELECT 2 FROM dual')
  assert.equal(formatSql({ sql: "select e'it\\'s', n'x', $$dollar; body$$ from t", dialect: 'postgres', stringEscapes: 'standard' }), "SELECT e'it\\'s', n'x', $$dollar; body$$ FROM t")
  assert.equal(formatSql({ sql: 'insert into t (a, b) values (1, 2), (3, 4) on conflict (a) do nothing', dialect: 'postgres' }), 'INSERT INTO t (a, b) VALUES (1, 2), (3, 4) ON CONFLICT (a) DO NOTHING')
  assert.equal(formatSql({ sql: 'insert into t (id, name, amount, created_at, status, note, owner_id, deleted_at) values (1, 2)', dialect: 'postgres' }), 'INSERT INTO t (id, name, amount, created_at, status, note, owner_id, deleted_at)\nVALUES (1, 2)')
  assert.equal(formatSql({ sql: '   \n\t ', dialect: 'postgres' }), '')
  assert.equal(formatSql({ sql: '/* only a comment */', dialect: 'postgres' }), '/* only a comment */')
})
