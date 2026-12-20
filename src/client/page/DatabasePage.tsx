/** The main panel (design §4): connection pane · toolbar · editor · results · status bar · AI pane (M2). */
import { useEffect, type ReactNode } from 'react'
import type { Workbench } from '../stores/index.ts'
import { useStore } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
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
    return <div style={{ ...ui.panel, ...ui.muted, padding: 16, flex: 1 }} data-dc-loading="">{props.t('app.loading')}</div>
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
  useEffect(() => { void workbench.connections.load() }, [workbench])

  const run = (): void => {
    const connectionId = connections.selectedId
    const selected = connections.items.find((item) => item.id === connectionId)
    if (connectionId === null || selected === undefined) return
    const tab = editor.tabs.find((candidate) => candidate.id === editor.activeId) ?? editor.tabs[0]
    if (tab === undefined || tab.kind !== 'sql' || tab.text.trim() === '') return
    // The tab's database, else the connection's configured default; a connection without one must be told
    // where to run before anything reaches the driver (M3 round 1).
    const database = tabDatabaseOf(tab, connectionId, selected.database)
    if (database === null) {
      workbench.results.reportError({ code: 'database/invalid-request', message: t('editor.pickDatabase'), details: {} })
      return
    }
    void workbench.runSql(connectionId, tab.text, tab.id, database)
  }

  const explain = (analyze: boolean): void => {
    const connectionId = connections.selectedId
    const selected = connections.items.find((item) => item.id === connectionId)
    if (connectionId === null || selected === undefined) return
    const tab = editor.tabs.find((candidate) => candidate.id === editor.activeId) ?? editor.tabs[0]
    if (tab === undefined || tab.kind !== 'sql' || tab.text.trim() === '') return
    const database = tabDatabaseOf(tab, connectionId, selected.database)
    if (database === null) {
      workbench.results.reportError({ code: 'database/invalid-request', message: t('editor.pickDatabase'), details: {} })
      return
    }
    void workbench.explainSql(connectionId, tab.text, analyze, database)
  }

  return (
    <div data-dc-page="" style={{ ...ui.panel, flex: 1, paddingTop: 'var(--dsh-frame-top-clearance, 0px)' }}>
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <ConnectionPanel t={t} useContextMenu={useContextMenu} openContextMenu={openContextMenu} />
        <div style={{ ...ui.panel, flex: 1, minWidth: 0 }}>
          <Toolbar t={t} onRun={run} onExplain={explain} />
          <EditorTabs t={t} onRun={run} />
          <ResultTabs t={t} />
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
