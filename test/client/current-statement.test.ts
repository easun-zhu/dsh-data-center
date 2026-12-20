/**
 * The current-statement highlight (M4 round 1): which lines are marked follows the caret, with the same
 * statement ranges the run will use. Exercised on an EditorState alone — no DOM — through the
 * `CurrentStatementMarks` facet the extension provides.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import {
  CURRENT_STATEMENT_LIMIT, CURRENT_STATEMENT_SYNC_LIMIT, CurrentStatementMarks, currentStatement, currentStatementSync, type CurrentStatementConfig,
} from '../../src/client/editor/current-statement.ts'

const standard: CurrentStatementConfig = { dialect: 'postgres', stringEscapes: 'standard' }

/** A fresh editor state with the extension, split once the way the mount does. */
function stateOf(doc: string, caret = 0, config: CurrentStatementConfig = standard): EditorState {
  const holder = { current: config }
  const created = EditorState.create({ doc, selection: { anchor: caret }, extensions: [currentStatement(holder)] })
  return created.update(currentStatementSync(created, config)).state
}

/** 0-based line numbers that carry the statement highlight. */
function markedLines(state: EditorState): readonly number[] {
  const lines: number[] = []
  state.facet(CurrentStatementMarks).between(0, state.doc.length, (from, _to, value) => {
    const spec = (value as unknown as { spec: { class?: string } }).spec
    if ((spec.class ?? '').includes('dc-cm-statement')) lines.push(state.doc.lineAt(from).number - 1)
  })
  return lines
}

test('current statement: the caret marks its statement; a multi-line statement marks every line', () => {
  const doc = 'SELECT a,\n       b\nFROM t;\nSELECT 2;\nDELETE FROM t;'
  assert.deepEqual(markedLines(stateOf(doc)), [0, 1, 2])
  assert.deepEqual(markedLines(stateOf(doc, doc.indexOf('SELECT 2'))), [3])
  // After the semicolon of the second statement, still on its line: that statement.
  assert.deepEqual(markedLines(stateOf(doc, doc.indexOf('SELECT 2') + 'SELECT 2;'.length)), [3])
  // On the blank-free boundary right before DELETE: the statement that follows.
  assert.deepEqual(markedLines(stateOf(doc, doc.indexOf('DELETE'))), [4])
  assert.deepEqual(markedLines(stateOf(doc, doc.length)), [4])
})

test('current statement: moving the caret moves the mark; a selection clears it', () => {
  const doc = 'SELECT 1;\nSELECT 2;\nSELECT 3;'
  let state = stateOf(doc)
  assert.deepEqual(markedLines(state), [0])
  state = state.update({ selection: { anchor: doc.indexOf('SELECT 3') + 3 } }).state
  assert.deepEqual(markedLines(state), [2])
  state = state.update({ selection: { anchor: 0, head: 5 } }).state
  assert.deepEqual(markedLines(state), [])
  state = state.update({ selection: { anchor: doc.indexOf('SELECT 2') } }).state
  assert.deepEqual(markedLines(state), [1])
})

test('current statement: a small script re-splits as it is typed; a large one waits for the explicit re-split', () => {
  // Typing a comment line above the statement makes it part of the statement (it runs with it), so both lines are marked.
  let state = stateOf('SELECT 1;\nSELECT 2;')
  state = state.update({ changes: { from: 0, insert: '-- note\n' }, selection: { anchor: 9 } }).state
  assert.deepEqual(markedLines(state), [0, 1])

  // Past the synchronous limit a change drops the ranges until the debounced re-split lands.
  const filler = `${' '.repeat(CURRENT_STATEMENT_SYNC_LIMIT)}\n`
  state = stateOf(`${filler}SELECT 1;\nSELECT 2;`, filler.length)
  assert.deepEqual(markedLines(state), [1])
  state = state.update({ changes: { from: 0, insert: '-- more\n' }, selection: { anchor: 10 } }).state
  assert.deepEqual(markedLines(state), [])
  state = state.update(currentStatementSync(state, standard)).state
  assert.deepEqual(markedLines(state), [0, 1, 2])

  // Past the highlight limit nothing is ever marked.
  const huge = `${'x'.repeat(CURRENT_STATEMENT_LIMIT + 1)}\nSELECT 1;`
  const holder = { current: standard }
  const tooBig = EditorState.create({ doc: huge, extensions: [currentStatement(holder)] })
  assert.equal(tooBig.update(currentStatementSync(tooBig, standard)).state.facet(CurrentStatementMarks).size, 0)
})

test('current statement: what the splitter refuses is not marked, until the semantics are known', () => {
  const doc = "SELECT 'a\\';\nSELECT 2;"
  // Unknown escape semantics: a backslash in a literal cannot be split, so nothing is highlighted.
  assert.deepEqual(markedLines(stateOf(doc, 0, { dialect: 'postgres', stringEscapes: 'unknown' })), [])
  assert.deepEqual(markedLines(stateOf(doc, doc.indexOf('SELECT 2'), { dialect: 'postgres', stringEscapes: 'standard' })), [1])
})
