/**
 * The statement at the caret, highlighted in the editor (M4 round 1, D23): the range that Ctrl+Enter and
 * the toolbar's 「执行当前」 will run, found with the same splitter the Host uses (`run-scope.ts`). A
 * non-empty selection is its own scope, so nothing is highlighted while the user selects.
 *
 * Ranges are re-split synchronously while the script is small (a few milliseconds at most), and debounced
 * for larger ones; past CURRENT_STATEMENT_LIMIT nothing is highlighted (running still splits on demand).
 */
import { Facet, RangeSetBuilder, StateEffect, StateField, type EditorState, type Extension, type Text, type TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import type { SqlDialect, StatementRange, StringEscapes } from '../../shared/index.ts'
import { statementAtCaret, statementRanges } from './run-scope.ts'

/** Scripts up to this length re-split on every keystroke (about 5 ms for 200 KB, measured on the dev machine). */
export const CURRENT_STATEMENT_SYNC_LIMIT = 200_000
/** Longer scripts are not highlighted at all (1 MB is the editor's persisted maximum, design §12). */
export const CURRENT_STATEMENT_LIMIT = 1_000_000
/** Quiet time after a change before a large script is re-split. */
const RECOMPUTE_DELAY = 150

export interface CurrentStatementConfig {
  readonly dialect: SqlDialect
  readonly stringEscapes: StringEscapes
}

/** A script and the statements it was split into; the two always belong together. */
interface Known {
  readonly doc: string
  readonly ranges: readonly StatementRange[]
}

const setKnown = StateEffect.define<Known | null>()

/** The highlight as a facet, readable from an EditorState alone (no view): tests and tooling use it. */
export const CurrentStatementMarks = Facet.define<DecorationSet, DecorationSet>({ combine: (values) => values[0] ?? Decoration.none })

const statementMark = Decoration.line({ class: 'dc-cm-statement' })
const statementFirstMark = Decoration.line({ class: 'dc-cm-statement dc-cm-statement-first' })

function knownOf(doc: string, config: CurrentStatementConfig): Known | null {
  const ranges = statementRanges(doc, config.dialect, config.stringEscapes)
  return ranges === null ? null : Object.freeze({ doc, ranges })
}

function marksFor(doc: Text, known: Known | null, selection: { readonly from: number; readonly to: number }): DecorationSet {
  if (known === null || known.doc.length !== doc.length || selection.to > selection.from) return Decoration.none
  const index = statementAtCaret(known.doc, known.ranges, selection.from)
  const range = index >= 0 ? known.ranges[index] : undefined
  if (range === undefined) return Decoration.none
  const fromLine = doc.lineAt(range.start)
  const toLine = doc.lineAt(Math.max(range.start, range.end - 1))
  const builder = new RangeSetBuilder<Decoration>()
  for (let number = fromLine.number; number <= toLine.number; number += 1) {
    const line = doc.line(number)
    builder.add(line.from, line.from, number === fromLine.number ? statementFirstMark : statementMark)
  }
  return builder.finish()
}

/**
 * One editor's current-statement highlight. `config` is read through a holder so the dialect and the escape
 * semantics can change without rebuilding the editor; `recompute(view)` re-splits after such a change.
 */
export function currentStatement(holder: { current: CurrentStatementConfig }): Extension {
  const knownField = StateField.define<Known | null>({
    create: () => null,
    update(value, transaction) {
      for (const effect of transaction.effects) if (effect.is(setKnown)) return effect.value
      if (!transaction.docChanged) return value
      // A small script is re-split right away; a large one drops its ranges until the debounced recompute.
      return transaction.newDoc.length <= CURRENT_STATEMENT_SYNC_LIMIT ? knownOf(transaction.newDoc.toString(), holder.current) : null
    },
  })
  const marksField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, transaction) {
      if (!transaction.docChanged && !transaction.selection && !transaction.effects.some((effect) => effect.is(setKnown))) return value
      return marksFor(transaction.state.doc, transaction.state.field(knownField), transaction.state.selection.main)
    },
    provide: (field) => [EditorView.decorations.from(field), CurrentStatementMarks.from(field)],
  })
  return [
    knownField,
    marksField,
    EditorView.theme({
      '.dc-cm-statement': { backgroundColor: 'var(--dsw-alias-bg-multi-select)' },
      '.cm-activeLine.dc-cm-statement': { backgroundColor: 'var(--dsw-alias-bg-multi-select)' },
      '.dc-cm-statement-first': { boxShadow: 'inset 2px 0 0 var(--dsw-alias-brand-primary)' },
    }),
    ViewPlugin.fromClass(class {
      private timer: ReturnType<typeof setTimeout> | undefined
      readonly view: EditorView
      constructor(view: EditorView) { this.view = view }
      update(update: ViewUpdate): void {
        if (!update.docChanged) return
        const length = update.state.doc.length
        if (length <= CURRENT_STATEMENT_SYNC_LIMIT || length > CURRENT_STATEMENT_LIMIT) return
        if (this.timer !== undefined) clearTimeout(this.timer)
        const doc = update.state.doc
        this.timer = setTimeout(() => {
          this.timer = undefined
          if (this.view.state.doc === doc) this.view.dispatch(currentStatementSync(this.view.state, holder.current))
        }, RECOMPUTE_DELAY)
      }
      destroy(): void {
        if (this.timer !== undefined) clearTimeout(this.timer)
      }
    }),
  ]
}

/**
 * A transaction that re-splits the editor's text now: on mount (a fresh state has no ranges) and after the
 * dialect or the escape semantics changed. Scripts past CURRENT_STATEMENT_LIMIT get no highlight. Pure,
 * so the highlight can be tested without a DOM.
 */
export function currentStatementSync(state: EditorState, config: CurrentStatementConfig): TransactionSpec {
  const doc = state.doc
  if (doc.length > CURRENT_STATEMENT_LIMIT) return {}
  return { effects: setKnown.of(knownOf(doc.toString(), config)) }
}

/** Apply `currentStatementSync` to a mounted editor. */
export function refreshCurrentStatement(view: EditorView, config: CurrentStatementConfig): void {
  view.dispatch(currentStatementSync(view.state, config))
}
