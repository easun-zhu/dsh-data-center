/**
 * Shell integration with DSH conversations: the right-hand AI panel bridge and "send SQL to AI",
 * which quotes the tab's current statement into the conversation draft bound to the tab's
 * connection (layout key `ai.session.<connectionId>`). Nothing is ever sent automatically.
 */
import { toUiError } from '../api.ts'
import { t } from '../i18n.ts'
import type { ConnectionsStore } from '../store/connectionsStore.ts'
import type { EditorStore } from '../store/editorStore.ts'
import { aiSessionLayoutKey, type PreferencesStore } from '../store/preferencesStore.ts'
import type { UiStore } from '../store/uiStore.ts'
import type { AiPanelBridge, AiSessionServices, RenderConversationSlot, SessionProviderLike } from './AiPanel.tsx'
import { manifestFor } from './helpers.ts'
import { sqlToRun } from './sql.ts'

export interface AiIntegrationDependencies {
  readonly editor: EditorStore
  readonly connections: ConnectionsStore
  readonly preferences: PreferencesStore
  readonly ui: Pick<UiStore, 'notify'> & Partial<Pick<UiStore, 'notifyError'>>
  readonly renderSlot?: RenderConversationSlot
  readonly SessionProvider?: SessionProviderLike
  readonly sessionServices?: AiSessionServices
  readonly report?: (message: string) => void
}

export interface AiIntegration {
  /** Present only when the DSH conversation slot and a session provider are both mounted. */
  readonly panel: AiPanelBridge | undefined
  sendToAi(tabId: string): boolean
  /** Quotes arbitrary text (e.g. a plan analysis ask) into the conversation draft bound to the tab's connection. */
  quoteText(tabId: string, text: string, note?: string): boolean
}

interface DraftConversation {
  input: { for(ctx: unknown): { insertQuote(text: string): boolean } }
}

const noopReport = (): void => undefined

export function createAiIntegration(deps: AiIntegrationDependencies): AiIntegration {
  const { editor, connections, preferences, ui } = deps
  const panel: AiPanelBridge | undefined = deps.renderSlot !== undefined && deps.SessionProvider !== undefined
    ? {
      renderSlot: deps.renderSlot, SessionProvider: deps.SessionProvider, sessionServices: deps.sessionServices, report: deps.report ?? noopReport,
      latestSessionFor: (connectionId) => preferences.store.get().layout[aiSessionLayoutKey(connectionId)],
      rememberSession: (connectionId, sessionId) => preferences.setLayoutValue(aiSessionLayoutKey(connectionId), sessionId ?? ''),
    }
    : undefined

  const insertIntoDraft = (tabId: string, text: string, note: string): boolean => {
    const tab = editor.tabOf(tabId)
    if (tab?.targetRef === undefined) return false
    const sessionServices = deps.sessionServices
    if (sessionServices === undefined) { ui.notify(t('DSH 的会话服务尚未挂载，无法发送到 AI。'), { sticky: true }); return false }
    const sessionId = preferences.store.get().layout[aiSessionLayoutKey(tab.targetRef.connectionId)]
    if (sessionId === undefined || sessionId === '') { ui.notify(t('这个连接还没有绑定的对话：先在右侧 AI 面板新建一个对话。'), { sticky: true }); return false }
    try {
      const scope = sessionServices.sessions.scope?.(sessionId)
      const conversation = scope?.get('conversation') as DraftConversation | undefined
      if (scope === undefined || conversation === undefined) { ui.notify(t('找不到这个对话的可写草稿。'), { sticky: true }); return false }
      if (!conversation.input.for(scope).insertQuote(text.replace(/\r\n?/g, '\n'))) { ui.notify(t('对话草稿当前不可写入（可能正在发送）。'), { sticky: true }); return false }
      preferences.setLayoutValue('aiCollapsed', '0')
      ui.notify(note)
      return true
    } catch (cause) {
      const error = toUiError(cause)
      const message = t('发送到 AI 失败：{message}', { message: error.message })
      if (ui.notifyError !== undefined) ui.notifyError({ ...error, message }, { sticky: true })
      else ui.notify(message, { sticky: true })
      return false
    }
  }
  const sendToAi = (tabId: string): boolean => {
    const tab = editor.tabOf(tabId)
    if (tab?.targetRef === undefined || tab.text.trim() === '') return false
    const connection = connections.connectionOf(tab.targetRef.connectionId)
    const profile = connection === undefined ? undefined : manifestFor(connections.store.get().drivers, connection.driverId, connection.productId)?.authoring
    const sql = sqlToRun(tab.text, editor.selectionOf(tabId), profile)
    return insertIntoDraft(tabId, sql, t('SQL 已作为引用放入 AI 对话草稿（尚未发送）。'))
  }
  return { panel, sendToAi, quoteText: (tabId, text, note = t('已放入 AI 对话草稿（尚未发送）。')) => insertIntoDraft(tabId, text, note) }
}
