/**
 * What a run runs (M4 round 1, D23). Three scopes, resolved from the editor's text and caret alone:
 *
 *   selection  the caret has a non-empty selection: exactly the selected text
 *   current    otherwise the statement the caret is in
 *   all        otherwise (no statement, or the splitter refused the text) the whole editor
 *
 * "Current" uses the shared splitter (`shared/sql-split.ts`), so the statement the user sees is the
 * statement the Host will execute. The Host still re-splits whatever text it receives: this module only
 * decides which text leaves the browser.
 */
import { DomainError, splitStatements, type SqlDialect, type StatementRange, type StringEscapes } from '../../shared/index.ts'

export interface SelectionLike {
  readonly from: number
  readonly to: number
}

export type RunScope =
  | { readonly kind: 'selection'; readonly sql: string }
  | { readonly kind: 'current'; readonly index: number; readonly sql: string }
  | { readonly kind: 'all'; readonly sql: string }

/**
 * The statements of a script, or null when the splitter refuses it (`database/split-error`: an unterminated
 * literal, or a backslash in a literal on a connection whose escape semantics are not known). The caller
 * falls back to the whole text and lets the Host report the error with its own wording.
 */
export function statementRanges(doc: string, dialect: SqlDialect, stringEscapes: StringEscapes): readonly StatementRange[] | null {
  try {
    return splitStatements(doc, dialect, { stringEscapes })
  } catch (error) {
    if (error instanceof DomainError && error.code === 'database/split-error') return null
    throw error
  }
}

/**
 * The statement the caret is in, as an index into `ranges`; -1 when there is none.
 *
 * A statement owns its whole last line: the terminating `;`, a trailing comment, anything up to the next
 * statement on that line. A caret right after `;` therefore still names the statement that was just typed.
 * On a line of its own between statements the nearest *following* statement is current (the one about to
 * be worked on), else the nearest preceding one.
 */
export function statementAtCaret(doc: string, ranges: readonly StatementRange[], caret: number): number {
  let following = -1
  let preceding = -1
  for (let i = 0; i < ranges.length; i += 1) {
    const { start, end } = ranges[i]!
    const next = ranges[i + 1]
    const newline = doc.indexOf('\n', end)
    const owned = newline < 0 ? doc.length : newline
    if (caret >= start && caret <= owned && (next === undefined || caret < next.start)) return i
    if (start > caret) {
      if (following < 0) following = i
      break
    }
    preceding = i
  }
  return following >= 0 ? following : preceding
}

/** The scope a run / EXPLAIN / "send to AI" acts on for the given text, selection and (possibly null) ranges. */
export function resolveRunScope(doc: string, selection: SelectionLike, ranges: readonly StatementRange[] | null): RunScope {
  if (selection.to > selection.from) return { kind: 'selection', sql: doc.slice(selection.from, selection.to) }
  if (ranges !== null) {
    const index = statementAtCaret(doc, ranges, selection.from)
    const range = index >= 0 ? ranges[index] : undefined
    if (range !== undefined) return { kind: 'current', index, sql: range.rawSql }
  }
  return { kind: 'all', sql: doc }
}
