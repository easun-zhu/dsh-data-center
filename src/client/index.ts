/**
 * Browser half entry (design §2.2 `client/index.ts`): main panel (with the session-scoped AI conversation
 * child) · sidebar entry · settings section · connection context menu · tool cards · ```sql fence layer
 * · the `@<connection>` composer source (D21). There is no slash command any more: a conversation gets
 * its connections from the workbench pane (primary) or from an `@` mention picked in any composer.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ReactNode } from 'react'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { createWorkbench, createConnectionMentionSource, errorText, type AiSessionServices, type Workbench } from './stores/index.ts'
import {
  DatabasePage, DbExplainToolCard, DbRunToolCard, EmbeddedConversationEntry, PanelIcon, SettingsSectionEntry, SqlFenceLayer,
  type ConnectionMenuAction, type ConnectionMenuValue, type ContextMenusLike, type OpenContextMenu,
} from './page/index.ts'
import { COLUMN_COPY_FORMATS, gridMenuActionsFor, ROW_COPY_FORMATS } from './grid/index.ts'
import { databaseContribution, type RemoteLike } from './remote/index.ts'
import { markPerf, PERF, registerBuiltinViews } from './views/index.ts'
import { dictionaries } from './locales.ts'
import { installStylesheet } from './stylesheet.ts'
import stylesheet from './styles.css'

export const NS = 'database'
export const inject = ['slots', 'locale', 'remote', 'remoteAccess']

interface LocaleLike {
  register(ns: string, locale: string, dict: Record<string, string>): () => void
  bind(ns: string): (key: string, params?: Record<string, string | number>) => string
}

/** The slice of the client slots service this entry uses (DSH's own slot types are declared by its packages). */
interface SlotsLike {
  inject(name: string, install: () => Disposable): Disposable
  register(definition: Record<string, unknown>, component: (props: never) => ReactNode): Disposable
}

/** A cordis child scope as used here. */
interface ScopeLike {
  get(name: string): unknown
  effect(register: () => Iterator<Disposable> | (() => void), label?: string): void
  logger?: { error(message: string): void }
}

/** The slice of DSH's `ctx.inputTriggers` the `@` source registers through (ui-input-trigger contract). */
interface InputTriggersLike {
  registerSource(source: InputTriggerSource): () => void
}

/** Late-bound: the workbench exists once the Remote namespace is mounted. */
interface EntryProps {
  workbench(): Workbench | undefined
  report(message: string): void
  openContextMenu?: OpenContextMenu
}

/** The session-scoped child slot of the main panel (design §5.1): declared here, rendered by the page. */
const CONVERSATION_SLOT = 'database.ai.conversation'

/** DSH's session / workspace services when they are mounted; the AI pane needs sessions, uiWorkspace and the Workspace list. */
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
  // The picker's live list (M4 round 13): id and title per Workspace, cached on the registry's
  // identity-stable snapshot so `useSyncExternalStore` sees one array until the list really changes.
  let cache: { snapshot: unknown; items: { workspaceId: string; title: string }[] } | undefined
  const workspaceItems = (): { workspaceId: string; title: string }[] => {
    const snapshot = workspaces?.list?.getSnapshot()
    if (cache?.snapshot === snapshot) return cache?.items ?? []
    const items = (snapshot?.items ?? []).map((item) => ({ workspaceId: item.workspaceId, title: item.title || item.workspaceId }))
    cache = { snapshot, items }
    return items
  }
  return {
    sessions,
    uiWorkspace,
    workspaces: workspaces?.list === undefined ? undefined : {
      getSnapshot: workspaceItems,
      subscribe: (listener) => workspaces.list!.subscribe?.(listener) ?? (() => {}),
    },
    /**
     * The Workspace a new conversation joins: the pane's pinned choice while that Workspace still exists
     * (M4 round 13), else the one the user is looking at (M2 finding 19) — the workspace holding the main
     * view's current session, the row the main view retains — else the most recently updated one.
     */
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

export async function apply(ctx: Context): Promise<void> {
  markPerf(PERF.applyStart)
  const locale = ctx.get('locale') as LocaleLike
  const slots = ctx.get('slots') as SlotsLike
  const remote = ctx.get('remote') as unknown as RemoteLike
  const remoteAccess = ctx.get('remoteAccess') as { whenAccess(action: string, install: () => Iterator<Disposable>): Disposable }
  const t = locale.bind(NS)

  // The workbench's look (colours, font roles, hover, elevation) is one plugin-owned stylesheet (D24).
  ctx.effect(() => installStylesheet(document, stylesheet), 'database: styles')
  for (const [id, dict] of Object.entries(dictionaries)) ctx.effect(() => locale.register(NS, id, dict), `database: ${id} dictionary`)
  const unmountRemote = await remote.$mount(databaseContribution)
  ctx.effect(() => unmountRemote, 'database: remote mount')
  ctx.effect(() => registerBuiltinViews(), 'database: result views')

  // The workbench is created inside the Remote inject below; the context-menu contribution reads it late.
  let workbench: Workbench | undefined
  let openContextMenu: OpenContextMenu | undefined
  const workbenchOf = (): Workbench | undefined => workbench

  // Right-click menu on connection rows (page/contextMenu.ts): contributed to DSH's shared `contextMenus`
  // service when that plugin is mounted; the page falls back to the native menu otherwise.
  ctx.inject(['contextMenus'], (scope: Context) => {
    const child = scope as unknown as ScopeLike
    const menus = scope.get('contextMenus') as ContextMenusLike | undefined
    if (menus === undefined) return
    openContextMenu = (target, point) => menus.open(target, point)
    const actions = (target: ConnectionMenuValue): readonly ConnectionMenuAction[] => {
      const wb = workbench
      if (wb === undefined) return []
      const { connectionId } = target
      const connected = wb.connections.isConnected(connectionId)
      return [
        connected
          ? { id: 'dsh-data-center.connection.disconnect', label: t('connections.disconnect'), run: () => wb.connections.disconnect(connectionId) }
          : {
              id: 'dsh-data-center.connection.connect', label: t('connections.connect'),
              run: async () => {
                const state = await wb.connections.connect(connectionId)
                if (state.state === 'error' && state.error !== undefined) menus.notify(errorText(state.error), false)
              },
            },
        { id: 'dsh-data-center.connection.open', label: t('connections.open'), run: () => wb.openConnection(connectionId) },
        { id: 'dsh-data-center.connection.edit', label: t('connections.edit'), run: () => wb.connections.requestEdit(connectionId) },
        { id: 'dsh-data-center.connection.delete', label: t('connections.delete'), danger: true, separatorBefore: true, run: () => wb.connections.requestDelete(connectionId) },
      ]
    }
    child.effect(() => menus.register({ id: 'dsh-data-center.connection', target: 'dcConnection', order: 10, resolve: actions }), 'database: connection context menu')
    // The data grid's menus (M4 round 3, D25): the grid that can act is the one mounted for the tab the
    // target names (grid/menu-bridge); no grid, no actions.
    const mark = (on: boolean): string => (on ? '✓ ' : '')
    child.effect(() => menus.register({
      id: 'dsh-data-center.gridColumn', target: 'dcGridColumn', order: 10,
      resolve: (target) => {
        const grid = gridMenuActionsFor(target.tabKey)
        if (grid === undefined) return []
        const direction = grid.sortDirection(target.column)
        return [
          { id: 'sort-asc', label: `${mark(direction === 'asc')}${t('grid.menu.sortAsc')}`, run: () => { grid.sort(target.column, 'asc') } },
          { id: 'sort-desc', label: `${mark(direction === 'desc')}${t('grid.menu.sortDesc')}`, run: () => { grid.sort(target.column, 'desc') } },
          ...(direction === null ? [] : [{ id: 'sort-none', label: t('grid.menu.sortNone'), run: () => { grid.sort(target.column, null) } }]),
          { id: 'filter', label: t('grid.menu.filterBy'), separatorBefore: true, run: () => { grid.filter(target.column) } },
          { id: 'autofit', label: t('grid.menu.autofit'), run: () => { grid.autofit(target.column) } },
          { id: 'hide', label: t('grid.menu.hide'), run: () => { grid.hide(target.column) } },
          { id: 'columns', label: t('grid.menu.columns'), run: () => { grid.openColumnList() } },
          ...COLUMN_COPY_FORMATS.map((format, index) => ({
            id: `copy-${format}`, label: t(`grid.menu.copy.${format}`), ...(index === 0 ? { separatorBefore: true } : {}),
            run: () => { void grid.copyColumn(target.column, format) },
          })),
        ] satisfies ConnectionMenuAction[]
      },
    }), 'database: grid column context menu')
    child.effect(() => menus.register({
      id: 'dsh-data-center.gridRow', target: 'dcGridRow', order: 10,
      resolve: (target) => {
        const grid = gridMenuActionsFor(target.tabKey)
        if (grid === undefined) return []
        return ROW_COPY_FORMATS.map((format) => ({ id: `copy-${format}`, label: t(`grid.menu.copy.${format}`), run: () => { void grid.copyRow(target.rowIndex, format) } })) satisfies ConnectionMenuAction[]
      },
    }), 'database: grid row context menu')
    // One cell (M4 round 7, D26): 查看值 opens the value viewer on that cell.
    child.effect(() => menus.register({
      id: 'dsh-data-center.gridCell', target: 'dcGridCell', order: 10,
      resolve: (target) => {
        const grid = gridMenuActionsFor(target.tabKey)
        if (grid === undefined) return []
        return [{ id: 'view', label: t('grid.menu.viewValue'), run: () => { grid.viewCell(target.rowIndex, target.column) } }] satisfies ConnectionMenuAction[]
      },
    }), 'database: grid cell context menu')
  })

  ctx.inject(['remote.database'], (scope: Context) => {
    const child = scope as unknown as ScopeLike
    const api = (scope.get('remote') as unknown as RemoteLike).database
    workbench = createWorkbench(api, sessionServicesOf(scope))
    const panel = workbench
    // The ```sql fence layer and the `@` source read the bindings in any session, also while the page is closed.
    void panel.ai.load()
    // `@<connection>[/<database>]` in any composer (D21): the picked connection joins that conversation's
    // target set on the Host; the mention itself is inserted as a reference the model reads with coordinates.
    scope.inject(['inputTriggers'], (triggers: Context) => {
      const service = triggers.get('inputTriggers') as InputTriggersLike | undefined
      if (service === undefined) return
      const source = createConnectionMentionSource({
        connections: () => panel.connections.getSnapshot().items,
        databasesOf: (connectionId) => {
          const databases = panel.browse.getSnapshot()[connectionId]?.databases
          return databases === undefined || databases === null ? null : databases.map((database) => database.name)
        },
        bindingOf: (sessionId, connectionId) => panel.ai.getSnapshot().bindings.find((binding) => binding.sessionId === sessionId && binding.connectionId === connectionId),
        ensureDatabases: (connectionId) => panel.browse.ensureDatabases(connectionId),
        addTarget: (sessionId, connectionId, database) => panel.addConversationTarget(sessionId, connectionId, database),
        report: (message) => { child.logger?.error(`database @ source: ${message}`) },
        t,
      })
      triggers.effect(() => service.registerSource(source), 'database: @ connection source')
    })
    // `t` comes from the renderer (`locale: NS` on every registration); injecting it again is a
    // duplicate-prop error (S0/S2 round 2). `t` is still used above for the two label thunks.
    const entry = (): EntryProps => ({
      workbench: workbenchOf,
      report: (message) => { child.logger?.error(`database panel: ${message}`) },
      // Read at render time: the context-menu service may mount after this scope.
      ...(openContextMenu === undefined ? {} : { openContextMenu }),
    })
    const showWorkbench = (): void => {
      const layout = scope.get('layout') as { selectPanel(id: string): void } | undefined
      layout?.selectPanel('database')
    }
    child.effect(() => remoteAccess.whenAccess('database/listConnections', function* () {
      yield slots.inject('main', () => slots.register({ name: 'main', key: 'database', locale: NS, inject: entry, children: { [CONVERSATION_SLOT]: { kind: 'single', scope: 'session' } } }, DatabasePage))
      yield slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: 'database', order: 1, locale: NS, label: () => t('app.title') }, PanelIcon))
      yield slots.inject('settings.section', () => slots.register({ name: 'settings.section', id: 'database', order: 80, locale: NS, label: () => t('settings.title'), inject: entry }, SettingsSectionEntry))
      // The embedded conversation (design §5.1): session-scoped child of the main panel, Chat view only.
      yield slots.inject(CONVERSATION_SLOT, () => slots.register({ name: CONVERSATION_SLOT, locale: NS, inject: entry }, EmbeddedConversationEntry as (props: never) => ReactNode))
      // Tool cards (design §10 toolview): keyed by tool name; a call to any other tool keeps DSH's generic row.
      yield slots.inject('tool.call.toolview', () => slots.register({ name: 'tool.call.toolview', key: 'db_read', id: 'dsh-data-center/toolview/db_read', locale: NS, inject: entry }, DbRunToolCard as (props: never) => ReactNode))
      yield slots.inject('tool.call.toolview', () => slots.register({ name: 'tool.call.toolview', key: 'db_execute', id: 'dsh-data-center/toolview/db_execute', locale: NS, inject: entry }, DbRunToolCard as (props: never) => ReactNode))
      yield slots.inject('tool.call.toolview', () => slots.register({ name: 'tool.call.toolview', key: 'db_explain', id: 'dsh-data-center/toolview/db_explain', locale: NS, inject: entry }, DbExplainToolCard as (props: never) => ReactNode))
      // ```sql fences of bound conversations get 「在工作台打开」 (design §5.2 AI → 编辑器).
      yield slots.inject('conversation.chat.markdown.fence', () => slots.register({
        name: 'conversation.chat.markdown.fence', key: 'sql', id: 'dsh-data-center/fence/sql', locale: NS,
        inject: () => ({ workbench: workbenchOf, showWorkbench, report: entry().report }),
      }, SqlFenceLayer as (props: never) => ReactNode))
    }) as unknown as Iterator<Disposable>, 'database: slots')
    return () => workbench?.dispose()
  })
  // The entry's own cost (D33): read by perfSummary() once the page has mounted and written to diagnostics.
  markPerf(PERF.applyEnd)
}
