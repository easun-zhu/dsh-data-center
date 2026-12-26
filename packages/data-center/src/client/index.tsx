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
import { createShellBindings, type ShellBindings } from './shell-bindings.ts'
import { EmbeddedConversationEntry, type AiSessionServices, type RenderConversationSlot, type SessionProviderLike, type WorkspaceItem } from './workbench/AiPanel.tsx'
import type { SessionPresetView } from './workbench/ai-preset.ts'
import type { ContextMenusLike, UseContextMenuLike } from './workbench/context-menu.ts'
import type { ShellLocale } from './workbench/Workbench.tsx'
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
  logger?: { error?(message: string): void; warn?(message: string): void }
}
interface RemoteAccessLike { whenAccess(action: string, install: () => Iterator<unknown>): unknown }
/** DSH's own directory-picker namespace on the `remote` service, mounted by its host/client packages. */
interface DirectoryPickerRemote { pick(signal: AbortSignal): Promise<unknown> }
/** What a Remote method returns before a generated client unwraps it. */
interface RemoteEnvelope { readonly ok?: boolean; readonly value?: unknown; readonly error?: { readonly message?: string } }
/** DSH's own `agentPresets` namespace on the `remote` service: the Host answer to a preset switch. */
interface AgentPresetsRemote { select(sessionId: string, agentPreset: string): Promise<unknown> }
interface PresetSelectEnvelope { readonly ok?: boolean; readonly value?: unknown; readonly error?: { readonly message?: string; readonly details?: { readonly reason?: unknown } } }

const CONVERSATION_SLOT = 'database.ai.conversation'
const EMPTY_WORKSPACE = { schemaVersion: 1 as const, tabs: [], activeTabId: null }

/**
 * Unwraps the directory picker's answer: the Desktop preload bridge resolves the path directly, a
 * Host Remote method resolves `{ ok, value }` or `{ ok: false, error }`.
 */
function unwrapPick(result: unknown): string | null {
  if (result !== null && typeof result === 'object' && 'ok' in (result as RemoteEnvelope)) {
    const envelope = result as RemoteEnvelope
    if (envelope.ok !== true) throw new Error(envelope.error?.message ?? 'directoryPicker.pick failed.')
    return typeof envelope.value === 'string' ? envelope.value : null
  }
  return typeof result === 'string' ? result : null
}

/** DSH session / workspace services, when mounted: the embedded AI pane needs sessions, uiWorkspace and the Workspace list. */
function sessionServicesOf(ctx: Context): AiSessionServices | undefined {
  const sessions = ctx.get('sessions') as (AiSessionServices['sessions'] & {
    refreshProjections?(sessionId: string): Promise<void>
    list?: {
      getSnapshot(): { byId?: Record<string, { id: string; retainedBy?: Record<string, number>; projectionValues?: { agentPreset?: string | null; agentPresetSelectable?: boolean } }> }
      subscribe?(listener: () => void): () => void
    }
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
    ...(sessions.list?.subscribe === undefined ? {} : {
      subscribeSessions: (listener: () => void): (() => void) => sessions.list!.subscribe!(listener),
    }),
    ...(sessions.refreshProjections === undefined ? {} : { refreshProjections: (sessionId: string): Promise<void> => sessions.refreshProjections!(sessionId) }),
    /** The preset projection the list carries for a session; a stale hint that is not listed reads as undefined. */
    presetOf: (sessionId: string): SessionPresetView | undefined => {
      const row = sessions.list?.getSnapshot().byId?.[sessionId]
      if (row === undefined) return undefined
      return { agentPreset: row.projectionValues?.agentPreset ?? null, selectable: row.projectionValues?.agentPresetSelectable === true }
    },
    /** Switch a still-selectable session's preset through DSH's own remote; the answer must name the requested preset. */
    selectPreset: async (sessionId: string, agentPreset: string): Promise<void> => {
      const agentPresets = (ctx.get('remote') as { agentPresets?: AgentPresetsRemote } | undefined)?.agentPresets
      if (agentPresets === undefined) throw new Error('remote.agentPresets is not mounted')
      const result = await agentPresets.select(sessionId, agentPreset) as PresetSelectEnvelope
      if (result.ok !== true) {
        const reason = result.error?.details?.reason
        throw new Error(typeof reason === 'string' ? reason : result.error?.message ?? `agent preset ${agentPreset} refused`)
      }
      if (result.value !== agentPreset) throw new Error(`agent preset selection applied ${String(result.value)} instead of ${agentPreset}`)
    },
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
  /** Shell-owned singletons and the bound locale, handed to the lazy workbench chunk by reference. */
  readonly shell: ShellBindings
  readonly locale: ShellLocale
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
    shell: props.shell, locale: props.locale,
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

  // Shell-owned singletons for the lazy workbench chunk. Each chunk is bundled on its own, so a
  // module-level registry imported by both the shell and a chunk exists twice and never shares
  // state: the shell registers nothing itself, it only publishes DSH's `contextMenus` service on
  // the bridge and the mounted Workbench (the copy that owns the menu controllers) registers the
  // contributions. The SQL-fence hand-off and the bound locale travel the same way.
  const shell = createShellBindings()
  ctx.inject(['contextMenus'], (menuCtx: Context) => {
    const child = menuCtx as unknown as ScopeLike
    const service = child.get('contextMenus') as ContextMenusLike | undefined
    if (service === undefined) { child.logger?.error?.('database: contextMenus injected but unavailable'); return }
    child.effect(() => shell.mountContextMenus(service), 'database: context menu service')
  })

  // The OS folder chooser for the SQL script tree. The Desktop preload bridge opens the local dialog
  // when present; otherwise DSH's `remote.directoryPicker` namespace does. Optional: the workbench
  // mounts without it and the sidebar reports the chooser as unavailable.
  ctx.inject(['remote.directoryPicker'], (pickerCtx: Context) => {
    const child = pickerCtx as unknown as ScopeLike
    const desktop = (globalThis as typeof globalThis & { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__
    if (desktop !== undefined) {
      child.effect(() => shell.mountDirectoryPicker(() => desktop.pick()), 'database: desktop directory picker')
      return
    }
    const remote = child.get('remote') as RemoteLike & { directoryPicker?: Partial<DirectoryPickerRemote> }
    const picker = remote.directoryPicker
    // Optional integration: real cordis only runs an inject scope once the key resolves, so this is
    // a diagnostic for an unexpected composition, not a failure of the workbench.
    if (picker?.pick === undefined) { child.logger?.warn?.('database: remote.directoryPicker injected but unavailable'); return }
    const pick: (signal: AbortSignal) => Promise<unknown> = picker.pick.bind(picker)
    child.effect(() => shell.mountDirectoryPicker(async () => unwrapPick(await pick(new AbortController().signal))), 'database: directory picker')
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
    // The locale the shell bound (`registerLocale` ran in the effect above) is handed to the chunk as data.
    const locale: ShellLocale = { translator: t, service: scope.get('locale') as LocaleLike | undefined }
    const entry = (): EntryProps => ({
      api, report, ...(sessionServices === undefined ? {} : { sessionServices }), shell, locale,
    })
    // The workbench's store bundle outlives panel switches (the shell holds it); it dies with this scope.
    childCtx.effect(() => () => shell.disposeWorkbenchStores(), 'database: workbench stores')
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
          openSqlInWorkbench: shell.workbenchRuntime.openSql,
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
