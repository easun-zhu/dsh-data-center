/** Editor module surface: the CodeMirror-backed SQL editor the page renders for SQL tabs, its run-scope maths and the formatter. */
export { SqlEditor, dialectFor, type EditorHandle, type SqlEditorProps } from './SqlEditor.tsx'
export { CURRENT_STATEMENT_LIMIT, CURRENT_STATEMENT_SYNC_LIMIT } from './current-statement.ts'
export { resolveRunScope, statementAtCaret, statementRanges, type RunScope, type SelectionLike } from './run-scope.ts'
export { formatSql, type FormatInput, type FormatOptions, type IndentStyle, type KeywordCase } from './format.ts'
