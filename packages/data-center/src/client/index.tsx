/** Browser half entry: generated v2 Remote descriptors, the restored workbench, settings and embedded AI slot. */
import { createElement, useEffect, useMemo, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { createDatabaseApi, databaseContribution, type DatabaseApi, type RemoteLike } from './generated-api.ts'
import { createPreferencesStore } from './store/preferencesStore.ts'
import { WORKBENCH_STYLES, WORKBENCH_STYLE_ID } from './styles.ts'
import { ErrorBoundary } from './workbench/ErrorBoundary.tsx'
import { SettingsView } from './workbench/SettingsView.tsx'
import { ensureEnglishDictionary, registerLocale, t, type LocaleLike } from './i18n.ts'
import { useUiLocaleRevision } from './i18n-react.ts'
import { useChunk } from './use-chunk.ts'
import { EmbeddedConversationEntry, type AiSessionServices, type RenderConversationSlot, type SessionProviderLike, type SessionReferenceLike, type WorkspaceItem } from './workbench/AiPanel.tsx'
import {
  COLUMN_COPY_FORMATS, ROW_COPY_FORMATS, connectionMenuActions, gridMenuActionsFor, type ContextMenusLike, type ContextMenuTargetMap, type MenuAction, type OpenContextMenu,
  type UseContextMenuLike,
} from './workbench/context-menu.ts'
import { SqlFenceLayer } from './workbench/SqlFenceLayer.tsx'
import { createConnectionMentionSource } from './workbench/mentions.ts'
import { DbExplainToolCard, DbRunToolCard } from './workbench/DbToolCard.tsx'

export const NS = 'database'
export const inject = ['slots', 'locale', 'remote', 'remoteAccess']

interface SlotsLike {
  inject(name: string, install: () => unknown): unknown
  register(definition: Record<string, unknown>, component: (props: never) => ReactNode): unknown
}
interface ScopeLike {
  get(name: string): unknown
  effect(register: () => unknown, label?: string): void
  logger?: { error?(message: string): void }
}
interface RemoteAccessLike { whenAccess(action: string, install: () => Iterator<unknown>): unknown }

const CONVERSATION_SLOT = 'database.ai.conversation'
const EMPTY_WORKSPACE = { schemaVersion: 1 as const, tabs: [], activeTabId: null }

/** DSH session / workspace services, when mounted: the embedded AI pane needs sessions, uiWorkspace and the Workspace list. */
function sessionServicesOf(ctx: Context): AiSessionServices | undefined {
  const sessions = ctx.get('sessions') as (AiSessionServices['sessions'] & {
    list?: { getSnapshot(): { byId?: Record<string, { id: string; retainedBy?: Record<string, number> }> } }
  }) | undefined
  const uiWorkspace = ctx.get('uiWorkspace') as AiSessionServices['uiWorkspace'] | undefined
  const workspaces = ctx.get('workspaces') as {
    list?: {
      getSnapshot(): { items?: { workspaceId: string; title?: string; sessionIds?: readonly string[]; updatedAt?: string }[] }
      subscribe?(listener: () => void): () => void
    }
  } | undefined
  if (sessions === undefined || uiWorkspace === undefined) return undefined
  let cache: { snapshot: unknown; items: WorkspaceItem[] } | undefined
  const workspaceItems = (): WorkspaceItem[] => {
    const snapshot = workspaces?.list?.getSnapshot()
    if (cache?.snapshot === snapshot) return cache?.items ?? []
    const items = (snapshot?.items ?? []).map((item) => ({ workspaceId: item.workspaceId, title: item.title || item.workspaceId }))
    cache = { snapshot, items }
    return items
  }
  return {
    sessions,
    uiWorkspace,
    ...(workspaces?.list === undefined ? {} : { workspaces: { getSnapshot: workspaceItems, subscribe: (listener: () => void) => workspaces.list!.subscribe?.(listener) ?? (() => undefined) } }),
    preferredWorkspaceId: (pinned?: string) => {
      const items = workspaces?.list?.getSnapshot().items ?? []
      if (items.length === 0) return undefined
      if (pinned !== undefined && pinned !== '' && items.some((item) => item.workspaceId === pinned)) return pinned
      const byId = sessions.list?.getSnapshot().byId ?? {}
      const mainSession = Object.values(byId).find((row) => (row.retainedBy?.mainView ?? 0) > 0)?.id
      const current = mainSession === undefined ? undefined : items.find((item) => item.sessionIds?.includes(mainSession))?.workspaceId
      if (current !== undefined) return current
      return [...items].sort((a, b) => Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? ''))[0]?.workspaceId
    },
  }
}

interface EntryProps {
  readonly api: DatabaseApi
  readonly sessionServices?: AiSessionServices
  readonly report?: (message: string) => void
  readonly renderSlot?: RenderConversationSlot
  readonly SessionProvider?: SessionProviderLike
  readonly useContextMenu?: UseContextMenuLike
  readonly openContextMenu?: OpenContextMenu
}

function MainEntry(props: EntryProps): ReactNode {
  useUiLocaleRevision()
  const chunk = useChunk('workbench')
  if (chunk.module === undefined) {
    if (chunk.error !== undefined) {
      return (
        <div className="dc-panel" style={{ padding: 16, gap: 8 }} data-dc-fatal="">
          <strong>{t('数据库工作台无法打开')}</strong>
          <div className="dc-error">{t('工作台资源加载失败：{message}', { message: chunk.error })}</div>
          <div><button type="button" className="dc-btn" onClick={chunk.retry}>{t('重试')}</button></div>
        </div>
      )
    }
    return <div className="dc-panel dc-muted" style={{ padding: 16, flex: 1 }} data-dc-loading="">{t('数据库工作台正在装载…')}</div>
  }
  return createElement(ErrorBoundary, { report: props.report }, createElement(chunk.module.Workbench, {
    api: props.api, ...(props.sessionServices === undefined ? {} : { sessionServices: props.sessionServices }),
    ...(props.report === undefined ? {} : { report: props.report }), ...(props.renderSlot === undefined ? {} : { renderSlot: props.renderSlot }),
    ...(props.SessionProvider === undefined ? {} : { SessionProvider: props.SessionProvider }),
    ...(props.useContextMenu === undefined ? {} : { useContextMenu: props.useContextMenu }),
    ...(props.openContextMenu === undefined ? {} : { openContextMenu: props.openContextMenu }),
  }))
}
/**
 * The settings section mounts only the preferences writer (`load()`): no workbench bootstrap, no
 * session poll and no workspace auto-save, so there is exactly one writer implementation and no
 * second one running behind the settings page.
 */
function SettingsEntry(props: EntryProps): ReactNode {
  useUiLocaleRevision()
  const api = props.api
  const preferences = useMemo(() => {
    const store = createPreferencesStore({ api, workspace: () => store.store.get().prefs?.workspace ?? EMPTY_WORKSPACE })
    return store
  }, [api])
  useEffect(() => { void preferences.load() }, [preferences])
  return createElement(ErrorBoundary, { report: props.report }, createElement(SettingsView, { preferences, api }))
}
function ConversationEntry(props: Parameters<typeof EmbeddedConversationEntry>[0]): ReactNode {
  useUiLocaleRevision()
  return createElement(ErrorBoundary, { report: props.report }, createElement(EmbeddedConversationEntry, props))
}
function PanelIcon(): ReactNode {
  return (
    <svg viewBox="0 0 64 64" width="18" height="18" aria-hidden="true">
      <ellipse cx="32" cy="18" rx="18" ry="6" fill="none" stroke="currentColor" strokeWidth="4" />
      <path d="M14 18v28c0 3.3 8.1 6 18 6s18-2.7 18-6V18" fill="none" stroke="currentColor" strokeWidth="4" />
      <path d="M14 32c0 3.3 8.1 6 18 6s18-2.7 18-6" fill="none" stroke="currentColor" strokeWidth="4" />
    </svg>
  )
}

export async function apply(ctx: Context): Promise<void> {
  const scope = ctx as unknown as ScopeLike
  const slots = scope.get('slots') as SlotsLike
  const remote = scope.get('remote') as RemoteLike
  const remoteAccess = scope.get('remoteAccess') as RemoteAccessLike
  // The English source-key dictionary is a separate chunk; load it before the locale service
  // binds the dictionaries so an English UI never flashes Chinese source keys.
  await ensureEnglishDictionary().catch(() => undefined)
  let t!: ReturnType<typeof registerLocale>
  scope.effect(() => {
    const registered = registerLocale(scope.get('locale') as LocaleLike | undefined)
    t = registered
    return () => registered.dispose()
  }, 'database: locale')
  const unmountRemote = await remote.$mount(databaseContribution)
  scope.effect(() => unmountRemote, 'database: remote mount')
  scope.effect(() => {
    const element = document.createElement('style')
    element.dataset.dcStyles = WORKBENCH_STYLE_ID
    element.textContent = WORKBENCH_STYLES
    document.head.appendChild(element)
    return () => { element.remove() }
  }, 'database: styles')

  // Restore the old right-click actions on DSH's shared popup. The mounted Workbench/ResultGrid supply
  // the handlers late, just like the old singleton workbench did; without the service the rows fall
  // back to `open` or the browser's native menu.
  let openContextMenu: OpenContextMenu | undefined
  ctx.inject(['contextMenus'], (menuCtx: Context) => {
    const child = menuCtx as unknown as ScopeLike
    const menus = child.get('contextMenus') as ContextMenusLike | undefined
    if (menus === undefined) return
    openContextMenu = (target, point) => menus.open(target, point)
    const mark = (on: boolean): string => (on ? '✓ ' : '')
    child.effect(() => menus.register({
      id: 'dsh-data-center.connection', target: 'dcConnection', order: 10,
      resolve: (target: ContextMenuTargetMap['dcConnection']): readonly MenuAction[] => connectionMenuActions(target),
    }), 'database: connection context menu')
    child.effect(() => menus.register({
      id: 'dsh-data-center.gridColumn', target: 'dcGridColumn', order: 10,
      resolve: (target: ContextMenuTargetMap['dcGridColumn']): readonly MenuAction[] => {
        const grid = gridMenuActionsFor(target.tabKey)
        if (grid === undefined) return []
        const direction = grid.sortDirection(target.column)
        return [
          { id: 'sort-asc', label: `${mark(direction === 'asc')}${t('ui.menu.sortAsc')}`, run: () => grid.sort(target.column, 'asc') },
          { id: 'sort-desc', label: `${mark(direction === 'desc')}${t('ui.menu.sortDesc')}`, run: () => grid.sort(target.column, 'desc') },
          ...(direction === null ? [] : [{ id: 'sort-none', label: t('ui.menu.sortNone'), run: () => grid.sort(target.column, null) }]),
          { id: 'filter', label: t('ui.menu.filter'), separatorBefore: true, run: () => grid.filter(target.column) },
          { id: 'autofit', label: t('ui.menu.autofit'), run: () => grid.autofit(target.column) },
          { id: 'hide', label: t('ui.menu.hide'), run: () => grid.hide(target.column) },
          { id: 'columns', label: t('ui.menu.columns'), run: () => grid.openColumnList() },
          ...COLUMN_COPY_FORMATS.map((format, index) => ({
            id: `copy-${format}`, label: t('ui.menu.copy', { format: format === 'tsv' ? t('TSV（可粘贴到 Excel）') : format.toUpperCase() }), separatorBefore: index === 0,
            run: () => grid.copyColumn(target.column, format),
          })),
        ]
      },
    }), 'database: grid column context menu')
    child.effect(() => menus.register({
      id: 'dsh-data-center.gridRow', target: 'dcGridRow', order: 10,
      resolve: (target: ContextMenuTargetMap['dcGridRow']): readonly MenuAction[] => {
        const grid = gridMenuActionsFor(target.tabKey)
        if (grid === undefined) return []
        return ROW_COPY_FORMATS.map((format) => ({
          id: `copy-${format}`, label: format === 'insert' ? t('ui.menu.copyInsert') : t('ui.menu.copy', { format: format === 'tsv' ? t('TSV（可粘贴到 Excel）') : format === 'json' ? 'JSON' : format === 'markdown' ? 'Markdown' : format.toUpperCase() }),
          run: () => grid.copyRow(target.rowIndex, format),
        }))
      },
    }), 'database: grid row context menu')
    child.effect(() => menus.register({
      id: 'dsh-data-center.gridCell', target: 'dcGridCell', order: 10,
      resolve: (target: ContextMenuTargetMap['dcGridCell']): readonly MenuAction[] => {
        const grid = gridMenuActionsFor(target.tabKey)
        if (grid === undefined) return []
        return [{ id: 'view', label: t('ui.menu.viewValue'), run: () => grid.viewCell(target.rowIndex, target.column) }]
      },
    }), 'database: grid cell context menu')
  })

  // The old page's embedded conversation needs three services to be mounted together: the Remote
  // namespace plus DSH's sessions and uiWorkspace. On a fresh Web start these appear asynchronously;
  // waiting for all three avoids capturing an undefined session service during the first render.
  ctx.inject(['remote.database', 'sessions', 'uiWorkspace'], (childCtx: Context) => {
    const child = childCtx as unknown as ScopeLike
    const api = createDatabaseApi(child.get('remote') as RemoteLike)
    const sessionServices = sessionServicesOf(childCtx)
    const report = (message: string): void => { child.logger?.error?.(`database panel: ${message}`) }
    const layout = child.get('layout') as { selectPanel?(panelId: string): void } | undefined
    const showWorkbench = (): void => { layout?.selectPanel?.('database') }
    const entry = (): EntryProps => ({
      api, report, ...(sessionServices === undefined ? {} : { sessionServices }),
      ...(openContextMenu === undefined ? {} : { openContextMenu }),
    })
    childCtx.inject(['inputTriggers'], (triggersCtx: Context) => {
      const triggers = (triggersCtx as unknown as ScopeLike).get('inputTriggers') as { registerSource(source: unknown): () => void } | undefined
      if (triggers === undefined) return
      ;(triggersCtx as unknown as ScopeLike).effect(() => triggers.registerSource(createConnectionMentionSource({ api, report })), 'database: @ connection source')
    })
    // Tool cards only render the bounded presentation metadata the Host attached to the tool result;
    // they make no Remote call, so they must not wait for (or depend on) connection access.
    for (const [key, component] of [['db_read', DbRunToolCard], ['db_execute', DbRunToolCard], ['db_explain', DbExplainToolCard]] as const) {
      child.effect(() => slots.inject('tool.call.toolview', () => slots.register({ name: 'tool.call.toolview', key, id: `dsh-data-center/toolview/${key}`, locale: NS, inject: entry }, component as (props: never) => ReactNode)), `database: ${key} tool card`)
    }
    child.effect(() => remoteAccess.whenAccess('database/listSessionBindings', function* () {
      yield slots.inject('conversation.chat.markdown.fence', () => slots.register({
        name: 'conversation.chat.markdown.fence', key: 'sql', id: 'dsh-data-center/fence/sql', locale: NS,
        inject: () => ({
          isBound: async (sessionId: string) => (await api.listSessionBindings(sessionId)).length > 0,
          showWorkbench,
        }),
      }, SqlFenceLayer as (props: never) => ReactNode))
    }) as unknown as Iterator<unknown>, 'database: sql fence slot')
    child.effect(() => remoteAccess.whenAccess('database/getPreferences', function* () {
      yield slots.inject('settings.section', () => slots.register({ name: 'settings.section', id: 'database', order: 80, locale: NS, label: () => t('ui.slot.settings'), inject: entry }, SettingsEntry as (props: never) => ReactNode))
    }) as unknown as Iterator<unknown>, 'database: settings slot')
    child.effect(() => remoteAccess.whenAccess('database/listConnections', function* () {
      yield slots.inject('main', () => slots.register({ name: 'main', key: 'database', locale: NS, inject: entry, children: { [CONVERSATION_SLOT]: { kind: 'single', scope: 'session' } } }, MainEntry as (props: never) => ReactNode))
      yield slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: 'database', order: 1, locale: NS, label: () => t('ui.slot.sidebar') }, PanelIcon))
      yield slots.inject(CONVERSATION_SLOT, () => slots.register({ name: CONVERSATION_SLOT, locale: NS, inject: entry }, ConversationEntry as (props: never) => ReactNode))
    }) as unknown as Iterator<unknown>, 'database: workbench slots')
  })
}
