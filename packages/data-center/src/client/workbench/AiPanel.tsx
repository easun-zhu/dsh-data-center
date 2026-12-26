/** The restored right-hand AI pane, bound through the v2 SessionBinding API and DSH's own session services. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { SessionBindingRecord } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { targetFromConnection } from './helpers.ts'
import { useNamespaces } from './catalog-hooks.ts'
import { DBA_PRESET, settleSessionPreset, watchSessionPreset, type SessionPresetView } from './ai-preset.ts'
import { EnvTag, Splitter, SPLITTER_STEP } from './ui.tsx'
import { ErrorCard } from './ErrorCard.tsx'

export interface SessionReferenceLike {
  readonly sessionId: string
  readonly ready: Promise<unknown>
  release(): void
}
export interface WorkspaceItem { readonly workspaceId: string; readonly title: string }
export interface WorkspaceSourceLike {
  getSnapshot(): readonly WorkspaceItem[]
  subscribe?(listener: () => void): () => void
}
export interface AiSessionServices {
  readonly sessions: {
    create(options: { workspaceId?: string; agentPreset?: string }): Promise<string>
    retain(sessionId: string, options: { source: string; facets: Readonly<Record<string, true>> }): SessionReferenceLike
    scope?(sessionId: string): { get(name: string): unknown } | undefined
  }
  /** The listed preset projection of a session; undefined while the list does not carry it. */
  presetOf?(sessionId: string): SessionPresetView | undefined
  /** Follow the Host session list; the panel keeps its conversation under the DBA preset through it. */
  subscribeSessions?(listener: () => void): () => void
  /** Switch a still-selectable session to a preset; rejects when the Host refuses or the remote is absent. */
  selectPreset?(sessionId: string, agentPreset: string): Promise<void>
  /** Re-read a session's projections from its log before the panel judges its preset. */
  refreshProjections?(sessionId: string): Promise<void>
  readonly uiWorkspace?: { openSession(sessionId: string): void }
  readonly workspaces?: WorkspaceSourceLike
  preferredWorkspaceId(pinned?: string): string | undefined
}
export type RenderConversationSlot = (name: 'database.ai.conversation', props: { headline?: ReactNode }) => ReactNode
export type SessionProviderLike = (props: { readonly session: SessionReferenceLike; readonly children?: ReactNode }) => ReactNode

export interface AiPanelBridge {
  readonly renderSlot: RenderConversationSlot
  readonly SessionProvider: SessionProviderLike
  readonly sessionServices?: AiSessionServices
  readonly report: (message: string) => void
  latestSessionFor(connectionId: string): string | undefined
  rememberSession(connectionId: string, sessionId?: string): void
}

const EMPTY_WORKSPACES: readonly WorkspaceItem[] = []
const noSubscription = (): (() => void) => () => undefined
const RETAIN = Object.freeze({ source: 'database', facets: Object.freeze({ conversation: true as const }) })
const AI_WIDTH = { min: 320, default: 420, max: 880 } as const

function widthOf(raw: string | undefined): number { const n = Number(raw); return raw !== undefined && raw !== '' && Number.isFinite(n) ? Math.min(AI_WIDTH.max, Math.max(AI_WIDTH.min, Math.round(n))) : AI_WIDTH.default }

export function RefAiPanel({ bridge }: { readonly bridge: AiPanelBridge }): ReactNode {
  const { stores } = useWorkbench()
  const { connections, editor, preferences } = stores
  const layout = useStoreSelector(preferences.store, (state) => state.layout)
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const selectedConnectionId = useStoreSelector(editor.store, (state) => state.selectedConnectionId)
  const selectedConnection = connectionList.find((candidate) => candidate.id === selectedConnectionId)
  const setLayoutValue = (key: string, value: string): void => preferences.setLayoutValue(key, value)
  const collapsed = layout.aiCollapsed === '1'
  const width = widthOf(layout.aiWidth)
  const dragStart = useRef(width)
  const expand = (): void => setLayoutValue('aiCollapsed', '0')
  const collapse = (): void => setLayoutValue('aiCollapsed', '1')
  if (collapsed) {
    return (
      <div data-dc-ai-rail="" className="dc-panel" style={{ flex: 'none', width: 36, alignItems: 'center', paddingTop: 8 }}>
        <button type="button" className="dc-btn dc-btn-ghost" style={{ writingMode: 'vertical-rl', padding: '8px 2px' }} onClick={expand} title={t('展开 AI 面板')} data-dc-ai-expand="">AI</button>
      </div>
    )
  }
  return (
    <div data-dc-ai-panel="" className="dc-panel" style={{ flex: 'none', width, position: 'relative' }}>
      <Splitter orientation="vertical" label={t('拖动调整 AI 面板宽度')} testId="data-dc-ai-splitter"
        style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 6, zIndex: 2 }}
        onDragStart={() => { dragStart.current = width }} onDrag={(dx) => setLayoutValue('aiWidth', String(Math.min(AI_WIDTH.max, Math.max(AI_WIDTH.min, dragStart.current - dx))))} onStep={(direction) => setLayoutValue('aiWidth', String(Math.min(AI_WIDTH.max, Math.max(AI_WIDTH.min, width - direction * SPLITTER_STEP))))} />
      <div className="dc-header" style={{ borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <span className="dc-muted" style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6 }} data-dc-ai-title="">AI{selectedConnection === undefined ? '' : ` · ${selectedConnection.name}`}{selectedConnection !== undefined && <EnvTag environment={selectedConnection.environment} color={selectedConnection.color} />}</span>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={collapse} title={t('收起 AI 面板')} aria-label={t('收起 AI 面板')} data-dc-ai-collapse="">›</button>
      </div>
      {selectedConnection === undefined && <div className="dc-muted" style={{ padding: 12 }}>{t('先在左侧新建或选择一个连接。')}</div>}
      {selectedConnection !== undefined && bridge.sessionServices === undefined && <div className="dc-muted" style={{ padding: 12 }}>{t('DSH 的会话服务尚未挂载，AI 面板暂不可用。')}</div>}
      {selectedConnection !== undefined && bridge.sessionServices !== undefined && <Conversation key={selectedConnection.id} bridge={bridge} services={bridge.sessionServices} connectionId={selectedConnection.id} connectionName={selectedConnection.name} />}
    </div>
  )
}

function Conversation({ bridge, services, connectionId, connectionName }: { readonly bridge: AiPanelBridge; readonly services: AiSessionServices; readonly connectionId: string; readonly connectionName: string }): ReactNode {
  const { commands, stores } = useWorkbench()
  const { preferences } = stores
  const layout = useStoreSelector(preferences.store, (state) => state.layout)
  const drivers = useStoreSelector(stores.connections.store, (state) => state.drivers)
  const connectionList = useStoreSelector(stores.connections.store, (state) => state.connections)
  const setLayoutValue = (key: string, value: string): void => preferences.setLayoutValue(key, value)
  const { renderSlot, SessionProvider } = bridge
  const [reference, setReference] = useState<SessionReferenceLike | null>(null)
  const [failure, setFailure] = useState<UiError>()
  const [connecting, setConnecting] = useState(true)
  const [primary, setPrimary] = useState<SessionBindingRecord>()
  const [comparisons, setComparisons] = useState<readonly SessionBindingRecord[]>([])
  const [generation, setGeneration] = useState(0)
  const freshRef = useRef(false)
  const bridgeRef = useRef(bridge); bridgeRef.current = bridge
  const workspaces = useSyncExternalStore(services.workspaces?.subscribe ?? noSubscription, () => services.workspaces?.getSnapshot() ?? EMPTY_WORKSPACES, () => EMPTY_WORKSPACES)
  const pinnedWorkspace = layout.aiWorkspaceId ?? ''

  useEffect(() => {
    let alive = true
    let held: SessionReferenceLike | undefined
    setConnecting(true); setFailure(undefined); setReference(null); setPrimary(undefined); setComparisons([])
    const fresh = freshRef.current; freshRef.current = false
    const open = async (): Promise<void> => {
      const hint = fresh ? undefined : bridgeRef.current.latestSessionFor(connectionId)
      let sessionId: string | undefined
      if (hint !== undefined && hint !== '') {
        try {
          const existing = await commands.bindings.list(hint)
          if (existing.some((binding) => binding.connectionId === connectionId)) sessionId = hint
        } catch { /* stale hint: create a new bound session below */ }
      }
      // A remembered conversation serves only under the DBA preset: switched back while still blank, replaced once a turn fixed another preset.
      if (sessionId !== undefined) sessionId = await settleSessionPreset(services, sessionId)
      if (!alive) return
      if (sessionId === undefined) {
        const workspaceId = services.preferredWorkspaceId(pinnedWorkspace)
        sessionId = await services.sessions.create({ ...(workspaceId === undefined ? {} : { workspaceId }), agentPreset: DBA_PRESET })
        await commands.bindings.bind({ sessionId, connectionId, role: 'primary' })
        bridgeRef.current.rememberSession(connectionId, sessionId)
      }
      if (!alive) return
      const retained = services.sessions.retain(sessionId, RETAIN)
      held = retained
      if (!alive) { retained.release(); return }
      setReference(retained)
      const bindings = await commands.bindings.list(sessionId)
      if (alive) { setPrimary(bindings.find((binding) => binding.connectionId === connectionId)); setComparisons(bindings.filter((binding) => binding.role === 'comparison')) }
    }
    void open().then(() => { if (alive) setConnecting(false) }, (cause: unknown) => { if (alive) { setFailure(toUiError(cause)); setConnecting(false) } })
    return () => { alive = false; held?.release() }
  }, [connectionId, generation, commands, services])

  // The main view's preset chip may switch a blank session this panel also shows; switch it back while the Host still allows it.
  useEffect(() => {
    if (reference === null || services.subscribeSessions === undefined) return
    return watchSessionPreset(services, reference.sessionId, services.subscribeSessions, (message) => bridgeRef.current.report(message))
  }, [reference, services])

  const connection = connectionList.find((candidate) => candidate.id === connectionId)
  const target = useMemo(() => (connection === undefined ? undefined : targetFromConnection(connection, drivers)), [connection, drivers])
  const namespaces = useNamespaces(target)
  const currentNamespace = primary?.namespace[0] ?? ''
  const chooseNamespace = (value: string): void => {
    if (reference === null) return
    setFailure(undefined)
    void commands.bindings.bind({ sessionId: reference.sessionId, connectionId, namespace: value === '' ? [] : [value], role: 'primary' }).then((next) => { setPrimary(next) })
      .catch((cause: unknown) => setFailure(toUiError(cause)))
  }
  const removeComparison = (id: string): void => {
    if (reference === null) return
    void commands.bindings.remove(reference.sessionId, id).then(() => { setComparisons((current) => current.filter((binding) => binding.connectionId !== id)) })
      .catch((cause: unknown) => setFailure(toUiError(cause)))
  }
  const newConversation = (): void => { freshRef.current = true; setGeneration((value) => value + 1) }
  const openMain = (): void => { if (reference !== null) services.uiWorkspace?.openSession(reference.sessionId) }

  return (
    <>
      <div className="dc-header" style={{ flex: 'none', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" className="dc-btn" disabled={reference === null || connecting} onClick={newConversation} title={t('新建一个绑定到这个连接的 DBA 对话')} data-dc-ai-new="">{t('新对话')}</button>
        {(services.workspaces !== undefined) && (
          <select className="dc-input" style={{ flex: '0 1 160px', minWidth: 0 }} value={pinnedWorkspace} onChange={(event) => setLayoutValue('aiWorkspaceId', event.target.value)} disabled={workspaces.length === 0} title={t('新对话加入的 Workspace')} aria-label={t('AI 对话工作区')} data-dc-ai-workspace="">
            <option value="">{t('跟随主视图 Workspace')}</option>{workspaces.map((workspace) => <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.title}</option>)}
          </select>
        )}
        <select className="dc-input" style={{ marginLeft: 'auto', maxWidth: 160 }} value={currentNamespace} onChange={(event) => chooseNamespace(event.target.value)} disabled={reference === null} title={t('这个会话的主连接命名空间')} data-dc-ai-database="">
          <option value="">{t('整个连接')}</option>{(namespaces.value ?? []).map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </div>
      {comparisons.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: '4px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', flex: 'none', alignItems: 'center' }} data-dc-ai-comparisons={comparisons.length}><span className="dc-muted">{t('只读对比')}</span>{comparisons.map((binding) => <span key={binding.connectionId} className="dc-pill dc-mono">{connectionList.find((item) => item.id === binding.connectionId)?.name ?? binding.connectionId}<button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 2px' }} onClick={() => removeComparison(binding.connectionId)} aria-label={t('移除对比连接')}>×</button></span>)}</div>}
      {failure !== undefined && <div role="alert" style={{ padding: 12 }} data-dc-ai-error=""><div className="dc-muted">{t('AI 对话暂不可用：{message}', { message: '' })}</div><ErrorCard error={failure} compact /></div>}
      {failure === undefined && connecting && <div className="dc-muted" style={{ padding: 12 }}>{t('正在准备绑定到当前连接的 AI 对话…')}</div>}
      {failure === undefined && reference !== null && (
        <SessionProvider session={reference}>
          {renderSlot('database.ai.conversation', { headline: `AI · ${connectionName}` })}
        </SessionProvider>
      )}
      {reference !== null && <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '0 10px 4px', flex: 'none' }}><button type="button" className="dc-btn dc-btn-ghost" onClick={openMain} title={t('在主会话视图中打开同一个对话')}>{t('在主会话中打开')}</button></div>}
    </>
  )
}

function ChatOnlyView(props: { readonly renderSlot: (name: string, props?: unknown) => ReactNode }): ReactNode {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

export interface EmbeddedConversationProps {
  readonly sessionId: string
  readonly useSession: (selector: (value: unknown) => unknown) => unknown
  readonly useSessions: (selector: (state: unknown) => unknown) => unknown
  readonly renderFactorySlot: (name: string, props: unknown, options?: unknown) => ReactNode
  readonly headline?: ReactNode
  readonly report?: (message: string) => void
}

/** Session-scoped child slot: the Chat-only factory view used by the old embedded AI pane. */
export function EmbeddedConversationEntry(props: EmbeddedConversationProps): ReactNode {
  const { sessionId, useSession, useSessions, renderFactorySlot } = props
  const session = useSession((value) => value) as { blank?: boolean; promptAttempted?: boolean; openState?: string } | undefined
  const blankSummary = useSessions((state) => (state as { byId?: Record<string, { blank?: boolean }> } | undefined)?.byId?.[sessionId]?.blank)
  const settling = !session?.promptAttempted && session?.openState === 'loading' && blankSummary !== true
  const phase = settling ? 'settling' : 'active'
  return (
    <div data-dc-ai-conversation={sessionId} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero: false }, { slots: { views: ChatOnlyView } })}
    </div>
  )
}
