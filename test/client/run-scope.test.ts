import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRunScope, statementAtCaret, statementRanges } from '../../src/client/editor/run-scope.ts'

/** Resolve a script with PostgreSQL semantics; `caret` is an empty selection at that offset. */
function scopeAt(doc: string, caret: number) {
  return resolveRunScope(doc, { from: caret, to: caret }, statementRanges(doc, 'postgres', 'standard'))
}

const caretOf = (doc: string, needle: string, occurrence = 0): number => {
  let at = -1
  for (let n = 0; n <= occurrence; n += 1) at = doc.indexOf(needle, at + 1)
  assert.ok(at >= 0, `${JSON.stringify(needle)} is in the script`)
  return at
}

test('run scope: a selection is the scope, whatever the ranges say', () => {
  const doc = 'SELECT 1;\nSELECT 2;\nSELECT 3;'
  const ranges = statementRanges(doc, 'postgres', 'standard')
  assert.deepEqual(resolveRunScope(doc, { from: 0, to: 8 }, ranges), { kind: 'selection', sql: 'SELECT 1' })
  // Two selected statements travel together; the Host splits them.
  assert.deepEqual(resolveRunScope(doc, { from: doc.indexOf('SELECT 2'), to: doc.length }, ranges), { kind: 'selection', sql: 'SELECT 2;\nSELECT 3;' })
  // A selection is run even when the splitter refused the whole text.
  const refusedSelection = "SELECT 'a\\'; SELECT 2"
  assert.deepEqual(resolveRunScope(refusedSelection, { from: refusedSelection.indexOf('SELECT 2'), to: refusedSelection.length }, null), { kind: 'selection', sql: 'SELECT 2' })
})

test('run scope: the caret picks its own statement, including right after the semicolon', () => {
  const doc = 'SELECT 1;\nSELECT 2;\nUPDATE t SET a = 1 WHERE id = 1;\nDELETE FROM t WHERE id = 2;\n'
  assert.deepEqual(scopeAt(doc, caretOf(doc, 'SELECT 1')), { kind: 'current', index: 0, sql: 'SELECT 1' })
  assert.deepEqual(scopeAt(doc, caretOf(doc, 'ELECT 2') + 3), { kind: 'current', index: 1, sql: 'SELECT 2' })
  assert.deepEqual(scopeAt(doc, caretOf(doc, 'SET a')), { kind: 'current', index: 2, sql: 'UPDATE t SET a = 1 WHERE id = 1' })
  // Right after `;` on the statement's line still names it.
  assert.deepEqual(scopeAt(doc, caretOf(doc, 'UPDATE t SET a') + 'UPDATE t SET a = 1 WHERE id = 1;'.length), { kind: 'current', index: 2, sql: 'UPDATE t SET a = 1 WHERE id = 1' })
  // At the very end of the script: the last statement, not "nothing".
  assert.deepEqual(scopeAt(doc, doc.length), { kind: 'current', index: 3, sql: 'DELETE FROM t WHERE id = 2' })
  // On the first character of a statement: that statement, not the one before.
  assert.deepEqual(scopeAt(doc, caretOf(doc, 'SELECT 2')), { kind: 'current', index: 1, sql: 'SELECT 2' })
})

test('run scope: a blank line takes the nearest following statement, else the nearest preceding one', () => {
  const doc = '\n\nSELECT 1;\n\nSELECT 2;\n\n\nSELECT 3;\n\n'
  assert.deepEqual(scopeAt(doc, 0), { kind: 'current', index: 0, sql: 'SELECT 1' })
  assert.deepEqual(scopeAt(doc, caretOf(doc, 'SELECT 2') - 1), { kind: 'current', index: 1, sql: 'SELECT 2' })
  assert.deepEqual(scopeAt(doc, caretOf(doc, 'SELECT 3') - 1), { kind: 'current', index: 2, sql: 'SELECT 3' })
  // Two blank lines before the last statement: the one that follows, not the one before.
  assert.deepEqual(scopeAt(doc, caretOf(doc, 'SELECT 3') - 2), { kind: 'current', index: 2, sql: 'SELECT 3' })
})

test('run scope: comments, CRLF, one-line scripts and routine bodies', () => {
  // A caret on a leading comment line belongs to the statement the comment introduces.
  const lead = '-- header\nSELECT 1;\nSELECT 2;'
  assert.deepEqual(scopeAt(lead, 2), { kind: 'current', index: 0, sql: '-- header\nSELECT 1' })
  // Whitespace after `;` on the same line still belongs to the statement; a comment there introduces the
  // next statement (the splitter attaches it to what follows, and so does the run).
  const trailing = 'SELECT 1; -- done\nSELECT 2;'
  assert.deepEqual(scopeAt(trailing, 'SELECT 1;'.length), { kind: 'current', index: 0, sql: 'SELECT 1' })
  assert.deepEqual(scopeAt(trailing, caretOf(trailing, '-- done')), { kind: 'current', index: 1, sql: '-- done\nSELECT 2' })
  // CRLF: the end of the first line still names its statement; the start of the next line names the next one.
  const crlf = 'SELECT 1;\r\nSELECT 2;\r\n'
  assert.deepEqual(scopeAt(crlf, 'SELECT 1;'.length), { kind: 'current', index: 0, sql: 'SELECT 1' })
  assert.deepEqual(scopeAt(crlf, 'SELECT 1;\r\n'.length), { kind: 'current', index: 1, sql: 'SELECT 2' })
  // Two statements on one line: the boundary is the start of the second.
  const same = 'SELECT 1;   SELECT 2'
  assert.deepEqual(scopeAt(same, 9), { kind: 'current', index: 0, sql: 'SELECT 1' })
  assert.deepEqual(scopeAt(same, 12), { kind: 'current', index: 1, sql: 'SELECT 2' })
  // A multi-line statement is one statement wherever the caret sits in it.
  const multi = 'SELECT a,\n       b\nFROM t;\nSELECT 2;'
  assert.deepEqual(scopeAt(multi, caretOf(multi, 'b\n')), { kind: 'current', index: 0, sql: 'SELECT a,\n       b\nFROM t' })
  // Routine bodies are never cut at an inner semicolon (MySQL: backslash escapes are the default there).
  const body = 'CREATE PROCEDURE p() BEGIN DELETE FROM a; END;\nSELECT 1;'
  const bodyRanges = statementRanges(body, 'mysql', 'backslash')
  assert.deepEqual(resolveRunScope(body, { from: caretOf(body, 'DELETE'), to: caretOf(body, 'DELETE') }, bodyRanges), { kind: 'current', index: 0, sql: 'CREATE PROCEDURE p() BEGIN DELETE FROM a; END;' })
})

test('run scope: nothing to pick, or a splitter refusal, falls back to the whole text', () => {
  assert.deepEqual(scopeAt('', 0), { kind: 'all', sql: '' })
  assert.deepEqual(scopeAt('   \n  ', 2), { kind: 'all', sql: '   \n  ' })
  assert.deepEqual(scopeAt('-- only a comment\n', 1), { kind: 'all', sql: '-- only a comment\n' })
  // The splitter refuses a backslash in a literal when the escape semantics are unknown.
  const refused = "SELECT 'a\\'; SELECT 2"
  assert.equal(statementRanges(refused, 'postgres', 'unknown'), null)
  assert.deepEqual(resolveRunScope(refused, { from: 3, to: 3 }, null), { kind: 'all', sql: refused })
  // With the semantics known, the same text splits and the caret picks a statement.
  const known = statementRanges(refused, 'postgres', 'standard')
  assert.equal(known?.length, 2)
  assert.deepEqual(resolveRunScope(refused, { from: refused.length, to: refused.length }, known), { kind: 'current', index: 1, sql: 'SELECT 2' })
})

test('statementAtCaret: no statements means no index; the ranges are read in order', () => {
  assert.equal(statementAtCaret('SELECT 1', [], 0), -1)
  const doc = 'SELECT 1;\nSELECT 2;'
  const ranges = statementRanges(doc, 'postgres', 'standard')!
  assert.equal(statementAtCaret(doc, ranges, 0), 0)
  assert.equal(statementAtCaret(doc, ranges, 11), 1)
  assert.equal(statementAtCaret(doc, ranges, doc.length), 1)
})
