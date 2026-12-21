/**
 * The main panel (design §4): connection pane · toolbar · editor · results · status bar · AI pane (M2).
 *
 * Runs have a scope (M4 round 1, D23): 「执行当前」 and Ctrl+Enter run the selection, else the statement at
 * the caret — resolved here from the mounted editor's own text and caret, with the same splitter the Host
 * uses; 「执行全部」 runs the whole tab. EXPLAIN takes the current statement for the same reason: it
 * accepts exactly one, and a tab may hold any number.
 */
import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import type { EditorTabSql, Engine, StringEscapes } from '../../shared/index.ts'
import { formatSql, resolveRunScope, statementRanges, type EditorHandle } from '../editor/index.ts'
import { insertQuoteInto, quoteTargetOf } from '../views/index.ts'
import type { Workbench } from '../stores/index.ts'
import { useStore } from '../stores/index.ts'
import { markPerf, PERF, recordPerf, ui, type Translate } from '../views/index.ts'
import { AiPanel, type RenderConversationSlot, type SessionProviderLike } from './AiPanel.tsx'
import { ConnectionPanel } from './ConnectionPanel.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import type { OpenContextMenu, UseContextMenuLike } from './contextMenu.ts'
import { EditorTabs } from './EditorTabs.tsx'
import { ResultTabs } from './ResultTabs.tsx'
import { StatusBar } from './StatusBar.tsx'
import { tabDatabaseOf, Toolbar } from './Toolbar.tsx'
import { WorkbenchProvider, useWorkbench } from './context.tsx'

export interface DatabasePageProps {
  readonly t: Translate
  readonly workbench: () => Workbench | undefined
  readonly report: (message: string) => void
  /** Injected by the context-menu service into every Slot scope (a hook: `useContextMenu()` → bindings); optional. */
  readonly useContextMenu?: UseContextMenuLike
  /** Supplied by the entry when `ctx.contextMenus` is mounted (fallback for a missing `useContextMenu`). */
  readonly openContextMenu?: OpenContextMenu
  /** Framework props of a slot that declares the session-scoped child `database.ai.conversation` (design §5.1). */
  readonly renderSlot?: RenderConversationSlot
  readonly SessionProvider?: SessionProviderLike
}

export function DatabasePage(props: DatabasePageProps): ReactNode {
  const workbench = props.workbench()
  if (workbench === undefined) {
    return <div className="dc-panel dc-muted" style={{ padding: 16, flex: 1 }} data-dc-loading="">{props.t('app.loading')}</div>
  }
  return (
    <ErrorBoundary t={props.t} report={props.report}>
      <WorkbenchProvider workbench={workbench}>
      <Layout t={props.t} useContextMenu={props.useContextMenu} openContextMenu={props.openContextMenu} report={props.report} renderSlot={props.renderSlot} SessionProvider={props.SessionProvider} />
      </WorkbenchProvider>
    </ErrorBoundary>
  )
}

function Layout(props: {
  readonly t: Translate
  readonly report: (message: string) => void
  readonly useContextMenu?: UseContextMenuLike
  readonly openContextMenu?: OpenContextMenu
  readonly renderSlot?: RenderConversationSlot
  readonly SessionProvider?: SessionProviderLike
}): ReactNode {
  const { t, useContextMenu, openContextMenu, report, renderSlot, SessionProvider } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const editor = useStore(workbench.editor)
  const ai = useStore(workbench.ai)
  const preferences = useStore(workbench.preferences)
  const results = useStore(workbench.results)
  useEffect(() => { void workbench.connections.load() }, [workbench])
  // The workbench is interactive from here (D33): the mark closes the "entry → page" window and writes the summary to diagnostics once.
  useEffect(() => {
    markPerf(PERF.pageMounted)
    recordPerf((kind, detail) => workbench.api.clientTrace(kind, detail))
  }, [workbench])
  /** The mounted SQL editor (null while a connection tab is active or the strip is empty). */
  const editorHandle = useRef<EditorHandle | null>(null)
  const onHandle = useCallback((handle: EditorHandle | null): void => { editorHandle.current = handle }, [])

  /**
   * `all` is the tab's text; `current` is the selection, else the statement at the caret, split as the Host
   * will. Escape semantics the workbench does not know yet read as `unknown`: a literal with a backslash
   * then sends the whole tab, and the Host reports the split error in its own words.
   */
  const scopedSql = (tab: EditorTabSql, mode: 'current' | 'all', engine: Engine, stringEscapes: StringEscapes | undefined): string => {
    const handle = editorHandle.current
    if (mode === 'all' || handle === null) return tab.text
    return resolveRunScope(handle.doc, handle.selection, statementRanges(handle.doc, engine, stringEscapes ?? 'unknown')).sql
  }

  const run = (mode: 'current' | 'all'): void => {
    const connectionId = connections.selectedId
    const selected = connections.items.find((item) => item.id === connectionId)
    // Silence reads as a broken shortcut (review P1-7): say why nothing ran.
    if (connectionId === null || selected === undefined) { workbench.results.reportNotice(t('run.noConnection')); return }
    if (results.running) { workbench.results.reportNotice(t('run.alreadyRunning')); return }
    const tab = editor.tabs.find((candidate) => candidate.id === editor.activeId) ?? editor.tabs[0]
    if (tab === undefined || tab.kind !== 'sql' || tab.text.trim() === '') return
    const sql = scopedSql(tab, mode, selected.engine, connections.browse[selected.id]?.info?.stringEscapes)
    if (sql.trim() === '') return
    // The tab's database, else the connection's configured default; a connection without one must be told
    // where to run before anything reaches the driver (M3 round 1).
    const database = tabDatabaseOf(tab, connectionId, selected.database)
    if (database === null) {
      workbench.results.reportError({ code: 'database/invalid-request', message: t('editor.pickDatabase'), details: {} })
      return
    }
    void workbench.runSql(connectionId, sql, tab.id, database)
  }

  const explain = (analyze: boolean): void => {
    const connectionId = connections.selectedId
    const selected = connections.items.find((item) => item.id === connectionId)
    if (connectionId === null || selected === undefined) return
    const tab = editor.tabs.find((candidate) => candidate.id === editor.activeId) ?? editor.tabs[0]
    if (tab === undefined || tab.kind !== 'sql' || tab.text.trim() === '') return
    const sql = scopedSql(tab, 'current', selected.engine, connections.browse[selected.id]?.info?.stringEscapes)
    const database = tabDatabaseOf(tab, connectionId, selected.database)
    if (database === null) {
      workbench.results.reportError({ code: 'database/invalid-request', message: t('editor.pickDatabase'), details: {} })
      return
    }
    void workbench.explainSql(connectionId, sql, analyze, database)
  }

  /** Aa 格式化 (M4 round 4, D31): the selection, else the whole tab, through one editor transaction; refused text stays as it is. */
  const format = (): void => {
    const handle = editorHandle.current
    const tab = editor.tabs.find((candidate) => candidate.id === editor.activeId) ?? editor.tabs[0]
    if (handle === null || tab === undefined || tab.kind !== 'sql' || tab.text.trim() === '') return
    const selected = connections.items.find((item) => item.id === connections.selectedId)
    const from = handle.selection.from
    const to = handle.selection.to
    const scope = from !== to ? { from, to } : { from: 0, to: handle.doc.length }
    const text = handle.doc.slice(scope.from, scope.to)
    try {
      const formatted = formatSql({ sql: text, dialect: selected?.engine ?? 'postgres', stringEscapes: selected === undefined ? undefined : connections.browse[selected.id]?.info?.stringEscapes }, preferences.format)
      if (formatted !== text) handle.replace(scope.from, scope.to, formatted)
    } catch (error) {
      workbench.results.reportError({ code: 'database/split-error', message: t('format.failed', { message: error instanceof Error ? error.message : String(error) }), details: {} })
    }
  }

  /** ⤴ 发给 AI (M4 round 4, D32): the run-scope SQL becomes a quote in the bound conversation's draft; nothing is sent. */
  const sendToAi = (): void => {
    const connectionId = connections.selectedId
    const selected = connections.items.find((item) => item.id === connectionId)
    const tab = editor.tabs.find((candidate) => candidate.id === editor.activeId) ?? editor.tabs[0]
    if (connectionId === null || selected === undefined || tab === undefined || tab.kind !== 'sql' || tab.text.trim() === '') return
    const target = quoteTargetOf(workbench.ai, connectionId)
    if (target === undefined || !insertQuoteInto(workbench.aiSessions?.services, target, scopedSql(tab, 'current', selected.engine, connections.browse[connectionId]?.info?.stringEscapes))) {
      workbench.results.reportError({ code: 'database/invalid-request', message: t('ai.sendFailed'), details: {} })
      return
    }
    workbench.ai.setCollapsed(false)
  }

  return (
    <div data-dc-page="" className="dc-panel" style={{ flex: 1, paddingTop: 'var(--dsh-frame-top-clearance, 0px)' }}>
      <div className="dc-page-row" style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <ConnectionPanel t={t} useContextMenu={useContextMenu} openContextMenu={openContextMenu} />
        <div className="dc-panel dc-workarea" data-dc-workarea="" style={{ flex: 1, minWidth: 0 }}>
          <Toolbar t={t} onRun={() => run('current')} onRunAll={() => run('all')} onExplain={explain} onFormat={format} onSendToAi={sendToAi}
            aiReady={quoteTargetOf(workbench.ai, connections.selectedId) !== undefined && workbench.aiSessions !== undefined} />
          <EditorTabs t={t} onRun={() => run('current')} onHandle={onHandle} />
          <ResultTabs t={t} useContextMenu={useContextMenu} openContextMenu={openContextMenu} />
          <StatusBar t={t} />
        </div>
        {renderSlot !== undefined && SessionProvider !== undefined && (
          <ErrorBoundary t={t} report={report}>
            <AiPanel t={t} report={report} renderSlot={renderSlot} SessionProvider={SessionProvider} />
          </ErrorBoundary>
        )}
      </div>
    </div>
  )
}
