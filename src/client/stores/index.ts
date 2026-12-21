/**
 * The browser half's state: one workbench object per plugin scope, handed to the page through context.
 * page → views → stores → remote → shared is the only direction (check-boundaries enforces it).
 */
import type { SessionBinding } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { createAiStore, AiSessions, type AiSessionServices, type AiStore } from './ai.ts'
import { createPreferencesStore, type PreferencesStore } from './preferences.ts'
import { createLayoutStore, type LayoutStore } from './layout.ts'
import { createBrowseStore, type BrowseStore } from './browse.ts'
import { createConnectionsStore, type ConnectionsStore } from './connections.ts'
import { createDetailNavStore, type DetailNavStore } from './detail-nav.ts'
import { createEditorStore, type EditorStore } from './editor.ts'
import { attachEditorPersistence } from './editor-persistence.ts'
import { createHistoryStore, type HistoryStore } from './history.ts'
import { createResultsStore, type ResultsStore } from './results.ts'
import { createSettingsStore, type SettingsStore } from './settings.ts'
import { createTableEditStore, type TableEditStore } from './table-edit.ts'
import { createTransactionsStore, type TransactionsStore } from './transactions.ts'

export * from './snapshot.ts'
export * from './ai.ts'
export * from './preferences.ts'
export * from './layout.ts'
export * from './browse.ts'
export * from './connections.ts'
export * from './detail-nav.ts'
export * from './editor.ts'
export * from './editor-persistence.ts'
export * from './history.ts'
export * from './mention.ts'
export * from './results.ts'
export * from './settings.ts'
export * from './table-edit.ts'
export * from './transactions.ts'

export interface Workbench {
  readonly api: DatabaseApi
  readonly connections: ConnectionsStore
  readonly browse: BrowseStore
  readonly editor: EditorStore
  readonly results: ResultsStore
  readonly settings: SettingsStore
  readonly ai: AiStore
  /** Workbench preferences (M4 round 4): the formatter options. */
  readonly preferences: PreferencesStore
  /** Pane geometry the user drags (M4 round 13): connection list width / collapse, results share of the height. */
  readonly layout: LayoutStore
  /**
   * Where each connection's detail tab was left (库 / 列表分区 / 表或过程 / 表分区 / 表过滤, review P1-2):
   * store state, so switching editor tabs and coming back — or generating SQL from a table and returning —
   * finds the detail where it was; the object search (M4 round 6, D28) lands here directly.
   */
  readonly detailNav: DetailNavStore
  /** The execution history mirror and its switch (M4 round 6, D29). */
  readonly history: HistoryStore
  /** Table data editing sessions, one per open table (M3). */
  readonly tableEdit: TableEditStore
  /** Managed transactions per SQL tab (M3): the Host's lease mirror and the tab's commit mode. */
  readonly transactions: TransactionsStore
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
  /** The toolbar's EXPLAIN (M3 计划树): one statement, estimated or really run (plain reads only). */
  explainSql(connectionId: string, sql: string, analyze: boolean, database?: string | null): Promise<void>
  /**
   * Closes an editor tab (M3): a tab that still holds a transaction rolls it back first — the caller
   * has already asked 提交 / 回滚 / 取消 through the UI — then drops the tab and its transaction state.
   */
  closeTab(tabId: string): Promise<void>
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
  // The strip as the user left it comes back on open and is saved on every change (design §12).
  const editorPersistence = attachEditorPersistence(editor, api, connections)
  const results = createResultsStore(api)
  const transactions = createTransactionsStore(api)
  const ai = createAiStore(api)
  const preferences = createPreferencesStore(api)
  void preferences.load()
  const layout = createLayoutStore()
  const aiSessions = services === undefined ? undefined : new AiSessions({ services, api, store: ai })
  transactions.start()
  return {
    api,
    connections,
    browse,
    editor,
    results,
    settings: createSettingsStore(api),
    ai,
    preferences,
    layout,
    detailNav: createDetailNavStore(),
    history: createHistoryStore(api),
    tableEdit,
    transactions,
    aiSessions,
    async openConnection(connectionId) {
      const item = connections.getSnapshot().items.find((candidate) => candidate.id === connectionId)
      await connections.activate(connectionId)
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
      // Manual mode (auto-commit off): the run opens the tab's transaction if it has none yet (M3). A
      // begin that fails is shown where run errors are shown and nothing is executed.
      if (tabId !== undefined && transactions.isManual(tabId) && transactions.of(tabId) === undefined) {
        const tx = await transactions.begin(tabId, connectionId, database)
        if (tx === undefined) {
          const error = transactions.getSnapshot().error
          results.reportError(error ?? { code: 'database/internal', message: 'The transaction could not be opened.', details: {} })
          return
        }
      }
      await results.startRun({ connectionId, sql, ...(tabId === undefined ? {} : { tabId }), ...(database === null || database === undefined ? {} : { database }) })
    },
    async closeTab(tabId) {
      if (transactions.of(tabId) !== undefined) await transactions.rollback(tabId)
      await transactions.releaseTab(tabId)
      editor.closeTab(tabId)
    },
    async explainSql(connectionId, sql, analyze, database = null) {
      if (!connections.isConnected(connectionId)) {
        const state = await connections.connect(connectionId)
        if (state.state !== 'connected') {
          results.reportError(state.error ?? { code: 'database/connection-not-found', message: 'The connection could not be opened.', details: {} })
          return
        }
      }
      await results.startExplain({ connectionId, sql, analyze, ...(database === null || database === undefined ? {} : { database }) })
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
    dispose() { editorPersistence.dispose(); aiSessions?.dispose(); transactions.dispose() },
  }
}
