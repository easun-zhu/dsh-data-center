/**
 * Restored CodeMirror 6 editor: bundled syntax highlighting, keyword/schema completion, brackets,
 * history/search from `basicSetup`, current-statement line decoration and the old run chords.
 * Dialect facts come from the product manifest's `SqlAuthoringProfile`; no editing decision reaches Host.
 */
import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import { Compartment, EditorState, Prec, RangeSetBuilder, StateEffect, StateField, type Extension, type Text, type TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView, keymap, placeholder as placeholderExtension, type DecorationSet } from '@codemirror/view'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { sql, type SQLNamespace } from '@codemirror/lang-sql'
import { dialectFor } from './editor-dialects.ts'
import { completionNamespace, sqlCompletionSource, type SqlColumnLoader, type SqlTableReference } from './sql-completion.ts'
import { tags } from '@lezer/highlight'
import { basicSetup } from 'codemirror'
import { historyField } from '@codemirror/commands'
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import type { EditorViewState } from '../store/editorStore.ts'
import { statementAtCaret, statementRanges, type StatementRange } from './sql.ts'
import { isSqlKeywordIdentifier, sqlIdentifierAt, type SqlIdentifier } from './sql-navigation.ts'

export interface SqlEditorProps {
  readonly value: string
  readonly onChange: (text: string) => void
  readonly onSelection: (from: number, to: number) => void
  readonly onRun: () => void
  readonly placeholder: string
  readonly profile?: SqlAuthoringProfile
  readonly namespace?: Readonly<Record<string, readonly string[]>>
  readonly defaultSchema?: string
  readonly loadColumns?: SqlColumnLoader
  readonly ariaLabel: string
  /** The view this tab left behind (caret, undo history, scroll); restored on mount when present. */
  readonly restoredState?: EditorViewState
  /** Receives the view's state when the editor unmounts (a tab or panel switch). */
  readonly onSaveState?: (state: EditorViewState) => void
  /** Whether the identifier currently under a modified pointer resolves to a catalog object (cursor feedback). */
  readonly canNavigateObject?: (identifier: SqlIdentifier) => boolean
  /** Ctrl/Cmd-click on an identifier; the workbench resolves it against the SQL tab's target catalog. */
  readonly onOpenObject?: (identifier: SqlIdentifier) => void | Promise<void>
}

/**
 * EditorState serializes custom fields only through an explicit name mapping; `historyField` is the
 * one the undo stack lives in, so passing it is what makes the history survive a remount.
 */
const SERIALIZED_FIELDS = { history: historyField }

/** A restored view (document, selection, undo history) when its JSON is usable; a fresh document otherwise. */
function initialEditorState(doc: string, extensions: Extension[], restored: EditorViewState | undefined): EditorState {
  if (restored !== undefined && restored.json !== null && typeof restored.json === 'object') {
    try { return EditorState.fromJSON(restored.json as Record<string, unknown>, { extensions }, SERIALIZED_FIELDS) }
    catch { /* JSON from another build or extension set: fall back to the document */ }
  }
  return EditorState.create({ doc, extensions })
}

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--dsh-terminal-font-size, 13px)', backgroundColor: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)' },
  '.cm-scroller': { fontFamily: 'var(--ds-font-family-code)', lineHeight: '1.5', overflow: 'auto' },
  '.cm-content': { padding: '10px 0', caretColor: 'var(--dsw-alias-brand-primary)' },
  '.cm-editor': { height: '100%' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--dsw-alias-brand-primary)' },
  '.cm-gutters': { backgroundColor: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-tertiary)', border: 'none', paddingLeft: '4px' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--dsw-alias-interactive-bg-hover)' },
  '.cm-activeLine': { backgroundColor: 'var(--dsw-alias-interactive-bg-hover)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--dsw-alias-interactive-bg-active)' },
  '.cm-matchingBracket, .cm-nonmatchingBracket': { backgroundColor: 'var(--dsw-alias-bg-multi-select)', outline: 'none' },
  '.cm-placeholder': { color: 'var(--dsw-alias-label-tertiary)' },
  '.cm-tooltip': { backgroundColor: 'var(--dsw-alias-bg-layer-2)', border: '0', borderRadius: 'var(--dsw-radius-md)', boxShadow: 'var(--dsw-elevation-panel)', color: 'var(--dsw-alias-label-primary)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--dsw-alias-interactive-bg-active)', color: 'var(--dsw-alias-label-primary)' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '2px 8px', fontFamily: 'var(--ds-font-family-code)' },
  '.cm-panels': { backgroundColor: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)' },
  '.cm-panels.cm-panels-top': { borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' },
  '.dc-cm-statement': { backgroundColor: 'var(--dsw-alias-bg-multi-select)' },
  '.cm-activeLine.dc-cm-statement': { backgroundColor: 'var(--dsw-alias-bg-multi-select)' },
  '.dc-cm-statement-first': { boxShadow: 'inset 2px 0 0 var(--dsw-alias-brand-primary)' },
})

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--dsw-alias-state-business-primary)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--dsw-alias-state-success-primary)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--dsw-alias-state-warn-primary)' },
  { tag: tags.comment, color: 'var(--dsw-alias-label-tertiary)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.standard(tags.name)], color: 'var(--dsw-alias-state-business-tertiary)' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--dsw-alias-label-primary)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--dsw-alias-label-secondary)' },
])

const CURRENT_STATEMENT_SYNC_LIMIT = 200_000
const CURRENT_STATEMENT_LIMIT = 1_000_000

interface CurrentConfig { readonly profile: SqlAuthoringProfile | undefined }
interface Known { readonly doc: string; readonly ranges: readonly StatementRange[] }
const setKnown = StateEffect.define<Known | null>()
const statementMark = Decoration.line({ class: 'dc-cm-statement' })
const statementFirstMark = Decoration.line({ class: 'dc-cm-statement dc-cm-statement-first' })

function knownOf(doc: string, config: CurrentConfig): Known | null {
  if (config.profile === undefined) return null
  try { return { doc, ranges: statementRanges(doc, config.profile) } } catch { return null }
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

function currentStatement(holder: { current: CurrentConfig }): Extension {
  const knownField = StateField.define<Known | null>({
    create: () => null,
    update(value, transaction) {
      for (const effect of transaction.effects) if (effect.is(setKnown)) return effect.value
      if (!transaction.docChanged) return value
      return transaction.newDoc.length <= CURRENT_STATEMENT_SYNC_LIMIT ? knownOf(transaction.newDoc.toString(), holder.current) : null
    },
  })
  const marksField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, transaction) {
      if (!transaction.docChanged && !transaction.selection && !transaction.effects.some((effect) => effect.is(setKnown))) return value
      return marksFor(transaction.state.doc, transaction.state.field(knownField), transaction.state.selection.main)
    },
    provide: (field) => EditorView.decorations.from(field),
  })
  return [knownField, marksField]
}

function syncStatement(state: EditorState, config: CurrentConfig): TransactionSpec {
  const doc = state.doc
  if (doc.length > CURRENT_STATEMENT_LIMIT) return { effects: setKnown.of(null) }
  return { effects: setKnown.of(knownOf(doc.toString(), config)) }
}

function languageExtension(
  profile: SqlAuthoringProfile | undefined,
  namespace: Readonly<Record<string, readonly string[]>> | undefined,
  defaultSchema: string | undefined,
  loadColumns: SqlColumnLoader,
): Extension {
  const dialect = dialectFor(profile)
  return [
    sql({
      dialect,
      ...(namespace === undefined ? {} : { schema: completionNamespace(namespace as SQLNamespace, profile, dialect) }),
      ...(defaultSchema === undefined || defaultSchema === '' ? {} : { defaultSchema }),
      upperCaseKeywords: true,
    }),
    dialect.language.data.of({
      autocomplete: sqlCompletionSource({
        profile, dialect, tables: namespace ?? {},
        ...(defaultSchema === undefined || defaultSchema === '' ? {} : { defaultSchema }),
        loadColumns,
      }),
    }),
  ]
}

export function SqlEditor(props: SqlEditorProps): ReactNode {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(undefined)
  const language = useRef(new Compartment())
  const latest = useRef(props)
  latest.current = props
  const config = useRef<CurrentConfig>({ profile: props.profile })
  const applied = useRef<CurrentConfig>(config.current)
  const loadColumnsRef = useRef(props.loadColumns)
  loadColumnsRef.current = props.loadColumns
  const loadColumns = useCallback((ref: SqlTableReference) => loadColumnsRef.current?.(ref) ?? Promise.resolve([]), [])

  useEffect(() => {
    if (host.current === null || view.current !== undefined) return
    const identifierAtPointer = (event: MouseEvent, current: EditorView): SqlIdentifier | undefined => {
      const profile = latest.current.profile
      if (profile === undefined) return undefined
      const offset = current.posAtCoords({ x: event.clientX, y: event.clientY })
      if (offset === null) return undefined
      return sqlIdentifierAt(current.state.doc.toString(), profile, offset)
    }
    const clearNavigationCursor = (current: EditorView): void => { current.contentDOM.style.cursor = '' }
    const extensions: Extension[] = [
      basicSetup,
      theme,
      syntaxHighlighting(highlight),
      language.current.of(languageExtension(latest.current.profile, latest.current.namespace, latest.current.defaultSchema, loadColumns)),
      currentStatement(config),
      placeholderExtension(latest.current.placeholder),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': latest.current.ariaLabel, spellcheck: 'false' }),
      EditorView.domEventHandlers({
        mousedown(event, current) {
          if (event.button !== 0 || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return false
          const profile = latest.current.profile
          const identifier = identifierAtPointer(event, current)
          if (profile === undefined || identifier === undefined || isSqlKeywordIdentifier(identifier, profile) || latest.current.onOpenObject === undefined) return false
          event.preventDefault()
          current.contentDOM.style.cursor = 'pointer'
          void Promise.resolve(latest.current.onOpenObject(identifier)).catch(() => undefined)
          return true
        },
        mousemove(event, current) {
          if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
            clearNavigationCursor(current)
            return false
          }
          const profile = latest.current.profile
          const identifier = identifierAtPointer(event, current)
          const navigable = profile !== undefined && identifier !== undefined && !isSqlKeywordIdentifier(identifier, profile)
            && latest.current.canNavigateObject?.(identifier) === true
          current.contentDOM.style.cursor = navigable ? 'pointer' : ''
          return false
        },
        mouseleave(_event, current) {
          clearNavigationCursor(current)
          return false
        },
        keyup(event, current) {
          if (!event.ctrlKey && !event.metaKey) clearNavigationCursor(current)
          return false
        },
      }),
      Prec.high(keymap.of([
        { key: 'Mod-Enter', run: () => { latest.current.onRun(); return true } },
        { key: 'Alt-Enter', run: () => { latest.current.onRun(); return true } },
      ])),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) latest.current.onChange(update.state.doc.toString())
        if (update.docChanged || update.selectionSet) {
          const selection = update.state.selection.main
          latest.current.onSelection(selection.from, selection.to)
        }
      }),
    ]
    const restored = latest.current.restoredState
    const created = new EditorView({
      state: initialEditorState(latest.current.value, extensions, restored),
      parent: host.current,
    })
    view.current = created
    const measure = (): void => { view.current?.requestMeasure() }
    const fonts = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    fonts?.observe(created.contentDOM)
    if (restored !== undefined) {
      // `MeasureRequest` is a structural `{ read, write? }`: the scroll offset is a DOM write, so it belongs in the write phase.
      created.requestMeasure({
        read: () => undefined,
        write: (_measure, view) => {
        view.scrollDOM.scrollTop = restored.scrollTop
        view.scrollDOM.scrollLeft = restored.scrollLeft
        },
      })
    }
    created.dispatch(syncStatement(created.state, config.current))
    const selection = created.state.selection.main
    latest.current.onSelection(selection.from, selection.to)
    return () => {
      fonts?.disconnect()
      latest.current.onSaveState?.({ json: created.state.toJSON(SERIALIZED_FIELDS), scrollTop: created.scrollDOM.scrollTop, scrollLeft: created.scrollDOM.scrollLeft })
      created.destroy()
      view.current = undefined
    }
  }, [])

  useEffect(() => {
    const current = view.current
    if (current === undefined || current.state.doc.toString() === props.value) return
    current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: props.value } })
  }, [props.value])

  useEffect(() => {
    const current = view.current
    if (current === undefined) return
    current.dispatch({ effects: language.current.reconfigure(languageExtension(props.profile, props.namespace, props.defaultSchema, loadColumns)) })
    const next: CurrentConfig = { profile: props.profile }
    config.current = next
    if (applied.current.profile !== next.profile) {
      current.dispatch(syncStatement(current.state, next))
      applied.current = next
    }
  }, [props.profile, props.namespace, props.defaultSchema, loadColumns])

  useEffect(() => {
    const current = view.current
    if (current === undefined) return
    current.contentDOM.setAttribute('aria-label', props.ariaLabel)
  }, [props.ariaLabel])

  return <div ref={host} data-dc-sql-editor="" style={{ flex: 1, minHeight: 120 }} />
}
