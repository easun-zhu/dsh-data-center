/**
 * S0 spike browser half.
 *
 * 1. Mounts a hand-written Remote contribution for the Host service `dcSpike` (S1: unary +
 *    stream over the Gateway's SRC mode), runs the probe calls and reports them back to the
 *    Host so the evidence lands in the Host log file.
 * 2. Registers a `sidebar.panellist` entry and a `main` keyed panel (S2) whose body embeds a
 *    full DSH conversation through the `conversation.content` factory (`variant: 'embedded'`),
 *    following the forge Review page's factory → session-scoped child slot chain.
 */
import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'

export const NS = 'dcSpike'
export const PANEL_ID = 'dc-spike'
export const inject = ['slots', 'locale', 'remote', 'remoteAccess', 'sessions', 'uiWorkspace', 'workspaces']

/* ---------- hand-written Remote contribution (TypertRemoteContribution shape) ---------- */

interface RemoteResult<T> {
  readonly ok: boolean
  readonly value?: T
  readonly error?: { code: string; message: string; details?: unknown }
}

interface StreamHandle<T> extends AsyncIterable<T> {
  dispose?(): void
}

interface SpikeApi {
  ping(text: string): Promise<RemoteResult<Record<string, unknown>>>
  watch(count: number, signal?: AbortSignal): StreamHandle<{ index: number; at: number }>
  report(step: string, detail: string): Promise<RemoteResult<unknown>>
  refuse(): Promise<RemoteResult<never>>
  policy(): Promise<RemoteResult<SpikePolicy>>
  setPolicy(patch: { requireApprovalForWrites?: boolean; maxRows?: number }): Promise<RemoteResult<SpikePolicy>>
  prepare(): Promise<RemoteResult<{ policy: SpikePolicy; generation: number }>>
  probeNonOwner(): Promise<RemoteResult<{ outcome: string; code?: string; reason?: string; message?: string }>>
  recordWorkbench(sessionId: string): Promise<RemoteResult<{ sessionId: string }>>
  workbench(): Promise<RemoteResult<{ sessionId: string | null }>>
}

interface SpikePolicy {
  revision: number
  requireApprovalForWrites: boolean
  maxRows: number
}

interface RemoteLike {
  $mount(contribution: unknown): Promise<() => Promise<void>>
  dcSpike: SpikeApi
}

function jsonParam(name: string): object {
  return {
    name,
    wire: name,
    source: 'json',
    codec: { mode: 'strict', typeSymbol: `dsh-data-center-s0-spike/${name}`, create: () => ({ parse: (value: unknown) => value }) },
  }
}

function descriptor(method: string, parameters: readonly string[], stream = false): object {
  return {
    id: `dsh-data-center-s0-spike/dcSpike.${method}`,
    service: 'dcSpike',
    namespace: 'dcSpike',
    method,
    ...(stream ? { mode: 'stream' } : {}),
    invocation: { kind: 'direct' },
    parameters: parameters.map(jsonParam),
    ...(stream ? { cancellation: { parameter: 'signal' } } : {}),
    result: { mode: 'src-json' },
  }
}

const contribution = {
  package: 'dsh-data-center-s0-spike',
  descriptors: [
    descriptor('ping', ['text']),
    descriptor('watch', ['count'], true),
    descriptor('report', ['step', 'detail']),
    descriptor('refuse', []),
    descriptor('policy', []),
    descriptor('setPolicy', ['patch']),
    descriptor('prepare', []),
    descriptor('probeNonOwner', []),
    descriptor('recordWorkbench', ['sessionId']),
    descriptor('workbench', []),
  ],
}

/* ---------- S1 probe from the browser ---------- */

async function runProbe(api: SpikeApi, report: (step: string, detail: string) => void): Promise<void> {
  report('probe/start', `href=${location.href}`)
  const ping = await api.ping('from-browser')
  report('probe/ping', JSON.stringify(ping))
  const items: unknown[] = []
  try {
    for await (const item of api.watch(3)) items.push(item)
    report('probe/stream', JSON.stringify({ items }))
  } catch (error) {
    report('probe/stream-error', String((error as { code?: string; message?: string }).code ?? error))
  }
  let seen = 0
  try {
    const handle = api.watch(40)
    for await (const _item of handle) {
      seen += 1
      if (seen === 2) handle.dispose?.()
      if (seen >= 2) break
    }
    report('probe/stream-cancel', `seen=${seen}`)
  } catch (error) {
    report('probe/stream-cancel-error', String((error as { code?: string; message?: string }).code ?? error))
  }
  try {
    const refused = await api.refuse()
    report('probe/refuse', JSON.stringify(refused))
  } catch (error) {
    report('probe/refuse-threw', String(error))
  }
  report('probe/done', '')
}

/** S4 probe: change the policy through the domain-backed Remote, then read what the next prepare sees. */
async function runPolicyProbe(api: SpikeApi, report: (step: string, detail: string) => void): Promise<void> {
  const before = await api.policy()
  report('s4/policy-before', JSON.stringify(before))
  const nextMaxRows = ((before.ok ? before.value!.maxRows : 1000) % 7) + 3
  const written = await api.setPolicy({ maxRows: nextMaxRows, requireApprovalForWrites: !before.ok ? true : !before.value!.requireApprovalForWrites })
  report('s4/setPolicy', JSON.stringify(written))
  const prepared = await api.prepare()
  report('s4/prepare-after-set', JSON.stringify(prepared))
  const nonOwner = await api.probeNonOwner()
  report('s4/non-owner', JSON.stringify(nonOwner))
}

/* ---------- S2: main panel with an embedded conversation ---------- */

type Translate = (key: string, params?: Record<string, string | number>) => string

interface SessionReference {
  readonly sessionId: string
  readonly ready: Promise<unknown>
  release(): void
}

/** Session-scoped child slot: the Chat view only, shown through the shared conversation content. */
function ChatOnlyView(props: { renderSlot(name: string, props?: unknown): ReactNode }): ReactNode {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

/**
 * S2 (hard-won): the transcript is computed only while some reference retains the Session's
 * `conversation` facet. `BoundConversation.follow` (ui-conversation) subscribes to the event
 * feed and folds the window only while `retainedFacets.conversation > 0`; otherwise it publishes
 * an empty transcript. Only the main view (`source: 'mainView'`) and the right Sidebar
 * (`source: 'sidebarView'`) declare the facet. A plain `retain(id, { source })` keeps the Session
 * object and its event connection — so the phase hooks update live — but the embedded transcript
 * stays empty until main opens the Session, which then folds the whole window at once.
 */
const RETAIN: { source: string; facets: Record<string, true> } = { source: 'dcSpike', facets: { conversation: true } }

interface EmbeddedProps {
  sessionId: string
  useSession(selector: (value: unknown) => unknown): unknown
  useConversation(selector: (value: unknown) => unknown): unknown
  useSessions(selector: (state: unknown) => unknown): unknown
  renderFactorySlot(name: string, props: unknown, options?: unknown): ReactNode
  headline?: ReactNode
  onWorkspaceSelected?: (workspaceId: string, adopt: unknown) => Promise<void>
  report(step: string, detail: string): void
}

function EmbeddedConversation(props: EmbeddedProps): ReactNode {
  const { sessionId, useSession, useConversation, useSessions, renderFactorySlot, headline, onWorkspaceSelected, report } = props
  const session = useSession((value) => value) as { blank?: boolean; awaitingFirstTurn?: boolean; running?: boolean; promptAttempted?: boolean; openState?: string }
  const conversation = useConversation((value) => value) as { activeTargets?: { size: number } }
  const active = (conversation.activeTargets?.size ?? 0) > 0 || (!session.blank && !session.awaitingFirstTurn) || !!session.running
  const blankSummary = useSessions((state) => (state as { byId?: Record<string, { blank?: boolean }> })?.byId?.[sessionId]?.blank)
  const settling = !active && !session.promptAttempted && session.openState === 'loading' && blankSummary !== true
  const hero = !active && !session.promptAttempted && (session.openState === 'open' || blankSummary === true)
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  const reported = useRef(phase)
  useEffect(() => {
    if (reported.current === phase) return
    reported.current = phase
    report('panel/conversation', `phase=${phase} openState=${session.openState ?? '-'} blank=${session.blank ?? '-'}`)
  }, [phase, report, session.openState, session.blank])
  useEffect(() => { report('panel/conversation', `rendered phase=${phase}`) }, [phase, report])
  return (
    <div data-dc-spike-conversation={sessionId} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero, headline, onWorkspaceSelected }, { slots: { views: ChatOnlyView } })}
    </div>
  )
}

/**
 * Error boundary around everything the spike panel renders. Without it a throw inside a
 * `main` entry unmounts the whole application root (white screen, app restart) — which is
 * exactly what happened the first time the panel was opened. The boundary reports the error
 * to the Host log and shows an inline notice instead.
 */
class SpikeBoundary extends Component<{ readonly report: (step: string, detail: string) => void; readonly children: ReactNode }, { readonly failed: string | null }> {
  state: { readonly failed: string | null } = { failed: null }

  static getDerivedStateFromError(error: unknown): { readonly failed: string } {
    return { failed: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const stack = error instanceof Error ? (error.stack ?? '') : ''
    const componentStack = typeof info.componentStack === 'string' ? info.componentStack : ''
    this.props.report('panel/error', `${this.state.failed ?? ''}\n${stack.slice(0, 1500)}\n${componentStack.slice(0, 1500)}`)
  }

  render(): ReactNode {
    if (this.state.failed !== null) {
      return <div role="alert" data-dc-spike-error="" style={{ padding: 16, whiteSpace: 'pre-wrap', fontSize: 13 }}>{`dc-spike panel failed: ${this.state.failed}`}</div>
    }
    return this.props.children
  }
}

interface WorkspacePaneProps {
  renderSlot(name: string, props?: unknown): ReactNode
  SessionProvider(props: { session: SessionReference; children?: ReactNode }): ReactNode
  t: Translate
  connect(): Promise<SessionReference | undefined>
  /** Open the conversation in another Workspace the hero lets the user pick. */
  selectWorkspace(workspaceId: string): Promise<SessionReference>
  report(step: string, detail: string): void
}

/** Factory root: opens (or reuses) a blank Session and renders the session-scoped conversation child inside its provider. */
function WorkspacePane(props: WorkspacePaneProps): ReactNode {
  const { renderSlot, SessionProvider, t, connect, selectWorkspace, report } = props
  const [reference, setReference] = useState<SessionReference | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const held = useRef<SessionReference | null>(null)
  useEffect(() => {
    report('panel/mount', 'workspace pane mounted')
    let alive = true
    void connect().then(
      (next) => {
        if (!alive) {
          next?.release()
          return
        }
        held.current = next ?? null
        setReference(next ?? null)
        if (next === undefined) setFailure(t('panel.unavailable'))
        report('panel/connect', next === undefined ? 'no workspace' : `session=${next.sessionId}`)
      },
      (error: unknown) => {
        const text = error instanceof Error ? error.message : String(error)
        report('panel/connect-error', text)
        if (alive) setFailure(text)
      },
    )
    return () => {
      alive = false
      held.current?.release()
      held.current = null
      report('panel/unmount', 'workspace pane unmounted')
    }
  }, [connect, report, t])
  if (failure !== null) {
    return (
      <div role="alert" style={{ padding: 16, fontSize: 13, whiteSpace: 'pre-wrap' }}>
        <div>{t('panel.unavailable')}</div>
        <div data-dc-spike-connect-error="" style={{ opacity: 0.75, marginTop: 6 }}>{failure}</div>
      </div>
    )
  }
  if (reference === null) return <div style={{ flex: 1 }} />
  const onWorkspaceSelected = async (workspaceId: string): Promise<void> => {
    const next = await selectWorkspace(workspaceId)
    held.current?.release()
    held.current = next
    setReference(next)
  }
  return (
    <div data-dc-spike-workspace={reference.sessionId} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <SessionProvider session={reference}>
        {renderSlot('dcSpike.conversation', { headline: t('panel.headline'), onWorkspaceSelected })}
      </SessionProvider>
    </div>
  )
}

interface MainPageProps {
  renderFactorySlot?(name: string, props?: unknown, options?: unknown): ReactNode
  t: Translate
  report(step: string, detail: string): void
}

function MainPageInner(props: MainPageProps): ReactNode {
  if (typeof props.renderFactorySlot !== 'function') {
    return <div role="alert" data-dc-spike-error="" style={{ padding: 16 }}>dc-spike: the main slot handed no renderFactorySlot (keys: {Object.keys(props).join(', ')})</div>
  }
  props.report('panel/render', `main page rendered; props=${Object.keys(props).join(',')}`)
  return (
    <div data-dc-spike-page-root="" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div data-dc-spike-page="" style={{ padding: '6px 12px', fontSize: 12, opacity: 0.7, flex: 'none' }}>{props.t('panel.title')}</div>
      {props.renderFactorySlot('dcSpike.workspace', {})}
    </div>
  )
}

function MainPage(props: MainPageProps): ReactNode {
  return (
    <SpikeBoundary report={props.report}>
      <MainPageInner {...props} />
    </SpikeBoundary>
  )
}

function PanelIcon(): ReactNode {
  return (
    <svg viewBox="0 0 64 64" width="18" height="18" aria-hidden="true">
      <ellipse cx="32" cy="18" rx="18" ry="6" fill="none" stroke="currentColor" strokeWidth="4" />
      <path d="M14 18v28c0 3.3 8.1 6 18 6s18-2.7 18-6V18" fill="none" stroke="currentColor" strokeWidth="4" />
    </svg>
  )
}

/* ---------- S4: a self-drawn settings section backed by the storage-domain policy ---------- */

interface SettingsSectionProps {
  api: SpikeApi
  report: (step: string, detail: string) => void
  t: Translate
}

function PolicySettingsSection(props: SettingsSectionProps): ReactNode {
  const { api, report, t } = props
  const [policy, setPolicyState] = useState<SpikePolicy | null>(null)
  const [draft, setDraft] = useState({ requireApprovalForWrites: true, maxRows: 1000 })
  const [status, setStatus] = useState('')
  useEffect(() => {
    void api.policy().then((result) => {
      if (result.ok) {
        setPolicyState(result.value!)
        setDraft({ requireApprovalForWrites: result.value!.requireApprovalForWrites, maxRows: result.value!.maxRows })
      } else setStatus(`${result.error!.code}: ${result.error!.message}`)
    })
  }, [api])
  const save = async (): Promise<void> => {
    const written = await api.setPolicy(draft)
    report('s4/settings-save', JSON.stringify(written))
    if (written.ok) {
      setPolicyState(written.value!)
      setStatus(t('settings.saved', { revision: written.value!.revision }))
    } else setStatus(`${written.error!.code}: ${written.error!.message}`)
  }
  const row = { display: 'flex', alignItems: 'center', gap: 8, margin: '8px 0', fontSize: 13 }
  return (
    <section data-dc-spike-settings="" style={{ padding: 12, maxWidth: 520, display: 'flex', flexDirection: 'column', gap: 4 }}>
      <h3 style={{ margin: '0 0 4px', fontSize: 15 }}>{t('settings.title')}</h3>
      <p style={{ margin: 0, fontSize: 12, opacity: 0.7 }}>{t('settings.hint')} {policy ? t('settings.revision', { revision: policy.revision }) : ''}</p>
      <label style={row}>
        <input type="checkbox" checked={draft.requireApprovalForWrites} onChange={(event) => setDraft({ ...draft, requireApprovalForWrites: event.target.checked })} />
        <span>{t('settings.requireApproval')}</span>
      </label>
      <label style={row}>
        <span>{t('settings.maxRows')}</span>
        <input type="number" min={1} value={draft.maxRows} onChange={(event) => setDraft({ ...draft, maxRows: Number(event.target.value) || 1 })} style={{ width: 120 }} />
      </label>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button type="button" onClick={() => { void save() }}>{t('settings.save')}</button>
        <span role="status" style={{ fontSize: 12, opacity: 0.8 }}>{status}</span>
      </div>
    </section>
  )
}

/* ---------- plugin entry ---------- */

const dictionaries: Record<string, Record<string, string>> = {
  zh: {
    'panel.title': '数据中心 S0 尖刺', 'panel.headline': '数据库工作台（尖刺）会话', 'panel.unavailable': '没有可用的工作区，无法开始会话。',
    'settings.title': '数据中心（尖刺）策略', 'settings.hint': '策略存放在 storage domain，保存后下一次 prepare 立即读到，不重载插件。', 'settings.revision': '当前修订 {revision}',
    'settings.requireApproval': '写操作需要审批', 'settings.maxRows': '结果行上限', 'settings.save': '保存', 'settings.saved': '已保存，修订 {revision}',
  },
  en: {
    'panel.title': 'Data center S0 spike', 'panel.headline': 'Database workbench (spike) conversation', 'panel.unavailable': 'No workspace is available, so no conversation can start.',
    'settings.title': 'Data center (spike) policy', 'settings.hint': 'The policy lives in a storage domain; the next prepare reads a save immediately, without reloading the plugin.', 'settings.revision': 'Current revision {revision}',
    'settings.requireApproval': 'Writes require approval', 'settings.maxRows': 'Result row cap', 'settings.save': 'Save', 'settings.saved': 'Saved, revision {revision}',
  },
}

export async function apply(ctx: Context): Promise<void> {
  const locale = ctx.get('locale') as { register(ns: string, locale: string, dict: Record<string, string>): () => void; bind(ns: string): Translate }
  const slots = ctx.get('slots') as Context['slots']
  const remote = ctx.get('remote') as RemoteLike
  const remoteAccess = ctx.get('remoteAccess') as { whenAccess(action: string, install: () => Iterator<Disposable>): Disposable }
  const sessions = ctx.get('sessions') as { retain(id: string, options: { source: string; facets?: Record<string, true> }): SessionReference }
  const uiWorkspace = ctx.get('uiWorkspace') as { connectWorkspace(workspaceId: string, options?: { agentPreset?: string }): Promise<string> }
  const workspaces = ctx.get('workspaces') as { list?: { getSnapshot(): { items?: { workspaceId: string; path: string; updatedAt?: string }[] } } } | undefined

  for (const [id, dict] of Object.entries(dictionaries)) ctx.effect(() => locale.register(NS, id, dict), `dc-spike: ${id} dictionary`)
  const t = locale.bind(NS)

  const unmountRemote = await remote.$mount(contribution)
  ctx.effect(() => unmountRemote, 'dc-spike: remote mount')

  const connect = async (): Promise<SessionReference | undefined> => {
    if (api === undefined) return undefined
    // S2: a recorded workbench Session is retained again (panel switch or page refresh) instead of opening a new blank one.
    const recorded = await api.workbench()
    report('panel/workbench-lookup', JSON.stringify(recorded))
    if (recorded.ok && recorded.value!.sessionId !== null && recorded.value!.sessionId !== undefined) {
      report('panel/connect', `retained workbench session ${recorded.value!.sessionId} facets=conversation`)
      return sessions.retain(recorded.value!.sessionId, RETAIN)
    }
    const items = [...(workspaces?.list?.getSnapshot().items ?? [])].sort((a, b) => Date.parse(b.updatedAt ?? '') - Date.parse(a.updatedAt ?? ''))
    const chosen = items[0]
    if (chosen === undefined) return undefined
    // S3: the workbench Session composes the DBA preset by default.
    const sessionId = await uiWorkspace.connectWorkspace(chosen.workspaceId, { agentPreset: 'dba-spike' })
    report('panel/connect', `new workbench session ${sessionId} preset=dba-spike`)
    await api.recordWorkbench(sessionId)
    return sessions.retain(sessionId, RETAIN)
  }

  // Late-bound: the namespace exists once the contribution is mounted (next inject block).
  let api: SpikeApi | undefined
  const report = (step: string, detail: string): void => { void api?.report(step, detail).catch(() => undefined) }

  ctx.inject(['remote.dcSpike'], (scope: Context) => {
    api = (scope.get('remote') as RemoteLike).dcSpike
    scope.effect(() => {
      report('client/apply', `inject ok; build=s4; workspaces=${workspaces?.list?.getSnapshot().items?.length ?? 'n/a'}`)
      void runProbe(api!, report).then(() => runPolicyProbe(api!, report), (error: unknown) => report('probe/failed', String(error)))
      return () => report('client/dispose', 'plugin scope disposed')
    }, 'dc-spike: probe')
  })

  const selectWorkspace = async (workspaceId: string): Promise<SessionReference> => {
    if (api === undefined) throw new Error('dc-spike: Remote not mounted')
    const sessionId = await uiWorkspace.connectWorkspace(workspaceId, { agentPreset: 'dba-spike' })
    report('panel/connect', `workspace picked → session ${sessionId}`)
    await api.recordWorkbench(sessionId)
    return sessions.retain(sessionId, RETAIN)
  }

  ctx.effect(() => remoteAccess.whenAccess('dcSpike/ping', function* () {
    // `t` comes from the renderer (`locale: NS`); injecting it again is a duplicate-prop error.
    yield slots.registerFactory({
      name: 'dcSpike.workspace', scope: 'root', locale: NS,
      inject: () => ({ connect, selectWorkspace, report }),
      children: { 'dcSpike.conversation': { kind: 'single', scope: 'session' } },
    }, WorkspacePane)
    yield slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({ report }) }, MainPage))
    yield slots.inject('dcSpike.conversation', () => slots.register({ name: 'dcSpike.conversation', locale: NS, inject: () => ({ report }) }, EmbeddedConversation))
    yield slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 30, locale: NS, label: () => t('panel.title') }, PanelIcon))
    // S4: a third-party settings page; the form talks to the storage-domain policy through our own Remote.
    yield slots.inject('settings.section', () => slots.register({
      name: 'settings.section', id: 'dc-spike', order: 90, locale: NS, label: () => t('settings.title'),
      inject: () => ({ api: () => api, report }),
    }, function PolicySettingsEntry(props: { api: () => SpikeApi | undefined; report: (step: string, detail: string) => void; t: Translate }) {
      const current = props.api()
      if (current === undefined) return null
      return <PolicySettingsSection api={current} report={props.report} t={props.t} />
    }))
  }), 'dc-spike: panel')
}
