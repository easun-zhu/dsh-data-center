/**
 * The editor's run keys (design §3.3, D23): Ctrl/Cmd+Enter and Alt+Enter run the current statement — the
 * selection, else the statement at the caret. They sit at HIGH precedence on purpose: `basicSetup`'s default
 * keymap binds `Mod-Enter` to `insertBlankLine`, and between two keymaps of equal precedence the one from
 * the extension listed earlier wins, so a plain `keymap.of` appended after `basicSetup` never saw the key
 * (M4 round 13: Ctrl+Enter inserted a blank line instead of running). Alt+Enter is the Web runtime's chord,
 * where Enter chords without Alt are reserved (S0/S6).
 */
import { Prec, type Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'

export function runKeymap(onRun: () => void): Extension {
  return Prec.high(keymap.of([
    { key: 'Mod-Enter', run: () => { onRun(); return true } },
    { key: 'Alt-Enter', run: () => { onRun(); return true } },
  ]))
}
