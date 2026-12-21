/**
 * The SQL editor's run keys (design §3.3, D23; M4 round 13): the binding for Mod-Enter / Alt-Enter must be
 * the first one CodeMirror finds, because basicSetup's default keymap binds Mod-Enter to insertBlankLine
 * and the earlier extension of equal precedence wins — which is how Ctrl+Enter came to insert a blank line
 * instead of running the statement. Checked on the combined keymap facet, which needs no DOM.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { keymap, type KeyBinding } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { runKeymap } from '../../src/client/editor/keymap.ts'

type Binding = KeyBinding & { run(state: EditorState, view: unknown): boolean }

/** The binding CodeMirror consults first for `key`: the facet answers one array per keymap in precedence order. */
function winnerOf(state: EditorState, key: string): Binding | undefined {
  return state.facet(keymap).flat().find((binding) => binding.key === key) as Binding | undefined
}

test('editor keymap: Mod-Enter and Alt-Enter run the statement ahead of basicSetup\'s insertBlankLine', () => {
  let runs = 0
  const state = EditorState.create({ extensions: [basicSetup, runKeymap(() => { runs += 1 })] })
  for (const key of ['Mod-Enter', 'Alt-Enter']) {
    const winner = winnerOf(state, key)
    assert.notEqual(winner, undefined, `${key} is bound`)
    assert.equal(winner!.run(state, undefined), true, `${key} is handled by the run binding`)
  }
  assert.equal(runs, 2)
  // The regression itself: basicSetup binds Mod-Enter (insertBlankLine), and a keymap appended after it
  // at default precedence loses to it.
  const plain: Binding = { key: 'Mod-Enter', run: () => true }
  const naive = EditorState.create({ extensions: [basicSetup, keymap.of([plain])] })
  const shadowed = winnerOf(naive, 'Mod-Enter')
  assert.notEqual(shadowed, plain, 'the later default-precedence keymap is not consulted first')
  assert.notEqual(shadowed, undefined, 'basicSetup binds Mod-Enter on its own')
})
