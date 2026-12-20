/**
 * The statement splitter (M4 round 1, D23) has one implementation, `shared/sql-split.ts`, which the Host's
 * classifier and the browser's run scope both use. This file pins what `analyzeSql` returns for a corpus
 * that covers every boundary rule the splitter has (comments, quotes, dollar quotes, q-quotes, routine
 * bodies, the SQL*Plus `/`, CRLF, leading comments, empty chunks): the snapshot was taken from the
 * pre-split implementation, so a refactor that moves a boundary by one character fails here.
 *
 * Update the snapshot deliberately: `node --test --experimental-strip-types --test-update-snapshot test/shared/sql-split.test.ts`
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, splitStatements } from '../../src/shared/index.ts'
import { analyzeSql } from '../../src/host/domain/sql-risk.ts'
import { CORPUS, type Dialect } from './sql-corpus.ts'

/** Plain, key-ordered rows: the snapshot must not depend on how the objects were frozen. */
function rows(sql: string, dialect: Dialect, escapes?: 'standard' | 'backslash'): unknown {
  return analyzeSql(sql, dialect, escapes === undefined ? {} : { stringEscapes: escapes }).map((s) => ({
    rawSql: s.rawSql, start: s.start, end: s.end, categories: s.categories, noWhere: s.noWhere, locks: s.locks, explainAnalyzes: s.explainAnalyzes,
  }))
}

test('splitter corpus: analyzeSql output is pinned (snapshot taken before the splitter moved into shared/)', (t) => {
  const actual = CORPUS.map(([sql, dialect, escapes]) => {
    try {
      return { ok: true, statements: rows(sql, dialect, escapes) }
    } catch (error) {
      // Malformed text throws the stable split error; record that instead of the message.
      assert.ok(error instanceof DomainError && error.code === 'database/split-error', String(error))
      return { ok: false, code: error.code }
    }
  })
  t.assert.snapshot(actual)
})

test('splitter corpus: every returned slice is the exact source text at its offsets', () => {
  for (const [sql, dialect, escapes] of CORPUS) {
    let statements
    try {
      statements = analyzeSql(sql, dialect, escapes === undefined ? {} : { stringEscapes: escapes })
    } catch {
      continue
    }
    let previousEnd = -1
    for (const s of statements) {
      assert.equal(sql.slice(s.start, s.end), s.rawSql, JSON.stringify(sql))
      assert.ok(s.end > s.start, JSON.stringify(sql))
      assert.ok(s.start >= previousEnd, `statements overlap in ${JSON.stringify(sql)}`)
      previousEnd = s.end
    }
  }
})

test('splitter: the shared ranges are the ones the Host executes, and it refuses the same text', () => {
  for (const [sql, dialect, escapes] of CORPUS) {
    const options = escapes === undefined ? {} : { stringEscapes: escapes }
    let analyzed
    try {
      analyzed = analyzeSql(sql, dialect, options)
    } catch (error) {
      // What the classifier refuses to split, the browser's splitter refuses too — never a different cut.
      assert.ok(error instanceof DomainError && error.code === 'database/split-error', String(error))
      assert.throws(() => splitStatements(sql, dialect, options), (e: unknown) => e instanceof DomainError && e.code === 'database/split-error', JSON.stringify(sql))
      continue
}

    const ranges = splitStatements(sql, dialect, options)
    assert.deepEqual(
      ranges.map((r) => [r.rawSql, r.start, r.end]),
      analyzed.map((s) => [s.rawSql, s.start, s.end]),
      JSON.stringify(sql),
    )
    for (const range of ranges) {
      assert.ok(Object.isFrozen(range))
      assert.equal(sql.slice(range.start, range.end), range.rawSql)
    }
  }
  // Routine bodies are one statement for the browser as well: no inner semicolon splits them (the
  // block's own terminating semicolon stays part of it, as it always did for the Host).
  assert.deepEqual(
    splitStatements('CREATE PROCEDURE p() BEGIN DELETE FROM a; END; SELECT 1', 'mysql').map((r) => r.rawSql),
    ['CREATE PROCEDURE p() BEGIN DELETE FROM a; END;', 'SELECT 1'],
  )
})

test('splitter: a large script splits in linear time (1 MB once took 16 s when each statement re-filtered the remainder)', () => {
  const statement = "SELECT o.id, o.total FROM orders o WHERE o.created_at > '2026-01-01' AND o.total > 100; -- note\n"
  const parts: string[] = []
  let size = 0
  while (size < 1_000_000) { parts.push(statement); size += statement.length }
  const sql = parts.join('')
  const started = performance.now()
  const ranges = splitStatements(sql, 'postgres', { stringEscapes: 'standard' })
  const elapsed = performance.now() - started
  assert.equal(ranges.length, parts.length)
  // Measured 27 ms; anything past this means the per-statement scan of the remainder is back.
  assert.ok(elapsed < 1000, `splitting 1 MB took ${elapsed.toFixed(0)} ms`)
})
