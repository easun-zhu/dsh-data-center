/**
 * The SQL editor (design §4 工作区, M1 "CodeMirror"): CodeMirror 6 bundled into this package. DSH ships
 * CodeMirror only inside its document-preview bundle, not on the browser module table (ASAR checked: that
 * bundle requires react / primitives / store and nothing else), so a third-party plugin brings its own.
 * The packages are confined to this module by check-boundaries; the page sees one component, `SqlEditor`.
 *
 * Colours come from `--dsw-alias-*` tokens only (design §4): the theme and the highlight style are plain
 * CSS, so variables work and the editor follows the DSH theme without a second set of literals.
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { EditorState, Compartment, type Extension } from '@codemirror/state'
import { EditorView, keymap, placeholder as placeholderExtension } from '@codemirror/view'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { MySQL, PostgreSQL, StandardSQL, sql, type SQLNamespace } from '@codemirror/lang-sql'
import { tags } from '@lezer/highlight'
import { basicSetup } from 'codemirror'
import type { Engine } from '../../shared/index.ts'

export interface SqlEditorProps {
  readonly value: string
  readonly onChange: (text: string) => void
  /** Run the editor's script: Ctrl/Cmd+Enter and Alt+Enter (the Web runtime reserves Enter chords without Alt, S0/S6). */
  readonly onRun: () => void
  readonly placeholder: string
  readonly engine: Engine
  /** Tables and columns the connection has shown so far; completes `db.table` and column names as the user types. */
  readonly namespace?: SQLNamespace
  /** The schema whose tables complete unqualified (`defaultSchema` of lang-sql). */
  readonly defaultSchema?: string
}

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '13px', backgroundColor: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '1.5', overflow: 'auto' },
  '.cm-content': { padding: '10px 0', caretColor: 'var(--dsw-alias-brand-primary)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--dsw-alias-brand-primary)' },
  '.cm-gutters': { backgroundColor: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-tertiary)', border: 'none', paddingLeft: '4px' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--dsw-alias-interactive-bg-hover)' },
  '.cm-activeLine': { backgroundColor: 'var(--dsw-alias-interactive-bg-hover)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--dsw-alias-interactive-bg-active)' },
  '.cm-matchingBracket, .cm-nonmatchingBracket': { backgroundColor: 'var(--dsw-alias-fill-tsp-secondary)', outline: 'none' },
  '.cm-placeholder': { color: 'var(--dsw-alias-label-tertiary)' },
  '.cm-tooltip': { backgroundColor: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '6px', color: 'var(--dsw-alias-label-primary)', fontSize: '12px' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--dsw-alias-interactive-bg-active)', color: 'var(--dsw-alias-label-primary)' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '2px 8px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
  '.cm-panels': { backgroundColor: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--dsw-alias-border-l3)' },
})

/** Keywords in the brand colour, strings green, numbers amber, comments dim — all through alias tokens. */
const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--dsw-alias-state-business-primary)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--dsw-alias-state-success-primary)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--dsw-alias-state-warn-primary)' },
  { tag: tags.comment, color: 'var(--dsw-alias-label-tertiary)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.standard(tags.name)], color: 'var(--dsw-alias-state-business-tertiary)' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--dsw-alias-label-primary)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--dsw-alias-label-secondary)' },
])

/** The dialect only changes what counts as a keyword and how identifiers are quoted; the Host's splitter stays authoritative. */
export function dialectFor(engine: Engine) {
  switch (engine) {
    case 'mysql': return MySQL
    case 'postgres': return PostgreSQL
    default: return StandardSQL
  }
}

export function SqlEditor(props: SqlEditorProps): ReactNode {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(undefined)
  const language = useRef(new Compartment())
  /** The callbacks are read through a ref so the keymap never needs reconfiguring when the page re-renders. */
  const latest = useRef(props)
  useEffect(() => { latest.current = props })

  useEffect(() => {
    if (host.current === null || view.current !== undefined) return
    const created = new EditorView({
      state: EditorState.create({
        doc: latest.current.value,
        extensions: [
          basicSetup,
          theme,
          syntaxHighlighting(highlight),
          language.current.of(languageExtension(latest.current)),
          placeholderExtension(latest.current.placeholder),
          EditorView.lineWrapping,
          keymap.of([
            { key: 'Mod-Enter', run: () => { latest.current.onRun(); return true } },
            { key: 'Alt-Enter', run: () => { latest.current.onRun(); return true } },
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString())
          }),
        ],
      }),
      parent: host.current,
    })
    view.current = created
    return () => { created.destroy(); view.current = undefined }
  }, [])

  const { value, engine, namespace, defaultSchema } = props
  useEffect(() => {
    const current = view.current
    if (current === undefined) return
    // External edits (new tab, persisted text) sync the doc; the user's own typing already matches.
    if (current.state.doc.toString() !== value) {
      current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: value } })
    }
  }, [value])
  useEffect(() => {
    view.current?.dispatch({ effects: language.current.reconfigure(languageExtension({ engine, namespace, defaultSchema } as SqlEditorProps)) })
  }, [engine, namespace, defaultSchema])

  return <div ref={host} data-dc-sql-editor="" style={{ flex: 1, minHeight: 120 }} />
}

function languageExtension(props: Pick<SqlEditorProps, 'engine' | 'namespace' | 'defaultSchema'>): Extension {
  return sql({
    dialect: dialectFor(props.engine),
    ...(props.namespace === undefined ? {} : { schema: props.namespace }),
    ...(props.defaultSchema === undefined || props.defaultSchema === '' ? {} : { defaultSchema: props.defaultSchema }),
    upperCaseKeywords: true,
  })
}
