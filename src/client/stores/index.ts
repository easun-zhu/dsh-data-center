/**
 * The browser half's state: one workbench object per plugin scope, handed to the page through context.
 * page → views → stores → remote → shared is the only direction (check-boundaries enforces it).
 */
import type { SessionBinding } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { createAiStore, AiSessions, type AiSessionServices, type AiStore } from './ai.ts'
import { createBrowseStore, type BrowseStore } from './browse.ts'
import { createConnectionsStore, type ConnectionsStore } from './connections.ts'
import { createEditorStore, type EditorStore } from './editor.ts'
import { createResultsStore, type ResultsStore } from './results.ts'
import { createSettingsStore, type SettingsStore } from './settings.ts'
import { createTableEditStore, type TableEditStore } from './table-edit.ts'

export * from './snapshot.ts'
export * from './ai.ts'
export * from './browse.ts'
export * from './connections.ts'
export * from './editor.ts'
export * from './mention.ts'
export * from './results.ts'
export * from './settings.ts'
export * from './table-edit.ts'

export interface Workbench {
  readonly api: DatabaseApi
  readonly connections: ConnectionsStore
  readonly browse: BrowseStore
  readonly editor: EditorStore
  readonly results: ResultsStore
  readonly settings: SettingsStore
  readonly ai: AiStore
  /** Table data editing sessions, one per open table (M3). */
  readonly tableEdit: TableEditStore
  /** Workbench conversations; undefined when DSH's session / workspace services are not mounted. */
  readonly aiSessions: AiSessions | undefined
  /**
   * DBeaver's double-click: select the connection, open its browse connection when needed, then show its
   * contents (库 / 表 / 会话) as a tab. Shared by the row gesture and the context-menu action.
   */
  openConnection(connectionId: string): Promise<void>
  /**
   * ▶ 运行: a disconnected connection is connected first (DBeaver-style), so a run never outpaces the
   * row's state dot; a failed connect is reported where run errors are shown and nothing is executed.
   */
  runSql(connectionId: string, sql: string, tabId?: string, database?: string | null): Promise<void>
  /** ```sql「在工作台打开」: the text lands in a new editor tab (or the active empty one). */
  openSqlInEditor(sql: string): void
  /**
   * Puts a connection into a conversation's target set on the Host (D21) — behind the `@<connection>`
   * mention and the pane's comparison chips: the primary when the conversation has none, else a
   * read-only comparison connection.
   */
  addConversationTarget(sessionId: string, connectionId: string, database?: string | null): Promise<SessionBinding>
  /** Drops a comparison connection of a conversation (D21). */
  removeConversationTarget(sessionId: string, connectionId: string): Promise<void>
  dispose(): void
}

export function createWorkbench(api: DatabaseApi, services?: AiSessionServices): Workbench {
  const browse = createBrowseStore(api)
  const tableEdit = createTableEditStore(api)
  // A dropped browse connection (disconnect, edit, delete) invalidates its cached 库 / 表 / 会话 lists and open edit sessions.
  const connections = createConnectionsStore(api, { onDropped: (id) => { browse.forget(id); tableEdit.forgetConnection(id) } })
  const editor = createEditorStore()
  const results = createResultsStore(api)
  const ai = createAiStore(api)
  const aiSessions = services === undefined ? undefined : new AiSessions({ services, api, store: ai })
  return {
    api,
    connections,
    browse,
    editor,
    results,
    settings: createSettingsStore(api),
    ai,
    tableEdit,
    aiSessions,
    async openConnection(connectionId) {
      const item = connections.getSnapshot().items.find((candidate) => candidate.id === connectionId)
      await connections.select(connectionId)
      if (!connections.isConnected(connectionId)) await connections.connect(connectionId)
      editor.openConnection(connectionId, item?.name ?? connectionId)
    },
    async runSql(connectionId, sql, tabId, database = null) {
      if (!connections.isConnected(connectionId)) {
        const state = await connections.connect(connectionId)
        if (state.state !== 'connected') {
          results.reportError(state.error ?? { code: 'database/connection-not-found', message: 'The connection could not be opened.', details: {} })
          return
        }
      }
      await results.startRun({ connectionId, sql, ...(tabId === undefined ? {} : { tabId }), ...(database === null || database === undefined ? {} : { database }) })
    },
    openSqlInEditor(sql) { editor.openSql(sql) },
    async addConversationTarget(sessionId, connectionId, database = null) {
      const binding = await unwrap(api.addSessionConnection(sessionId, connectionId, database))
      ai.adopt(binding)
      return binding
    },
    async removeConversationTarget(sessionId, connectionId) {
      await unwrap(api.removeSessionConnection(sessionId, connectionId))
      ai.forgetConnection(sessionId, connectionId)
    },
    dispose() { aiSessions?.dispose() },
  }
}
