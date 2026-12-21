/**
 * The right-hand AI pane (design §4, §5.2): the selected connection's workbench conversation embedded as
 * a full DSH session (Chat view), with 新对话 / 在主会话中打开, the primary connection's database picker
 * and the comparison connections (D21) as removable chips. The conversation is created under the DBA
 * preset and bound to the connection before it is shown (design §5.2 "先 bindSession 再显示 composer");
 * switching the connection switches the conversation.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ErrorInfo } from '../../shared/index.ts'
import { toErrorInfo, useStore, type SessionReferenceLike, type WorkspaceSourceLike } from '../stores/index.ts'
import { ui, EnvTag, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'
import { SPLITTER_STEP, Splitter } from './Splitter.tsx'

/** The framework-wired session area the `main` slot receives when it declares a session-scoped child. */
export interface SessionProviderLike {
  (props: { readonly session: SessionReferenceLike; readonly children?: ReactNode }): ReactNode
}

export interface RenderConversationSlot {
  (name: 'database.ai.conversation', props: { readonly headline?: ReactNode }): ReactNode
}

export interface AiPanelProps {
  readonly t: Translate
  readonly report: (message: string) => void
  readonly renderSlot: RenderConversationSlot
  readonly SessionProvider: SessionProviderLike
}

/** The Workspace list for the picker, live; empty while the registry service is not mounted or has not answered. */
function useWorkspaces(source: WorkspaceSourceLike | undefined): readonly { readonly workspaceId: string; readonly title: string }[] {
  return useSyncExternalStore(source?.subscribe ?? noSubscription, () => source?.getSnapshot() ?? [], () => [])
}

const noSubscription = (): (() => void) => () => {}

export function AiPanel(props: AiPanelProps): ReactNode {
  const { t, report, renderSlot, SessionProvider } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const ai = useStore(workbench.ai)
  useEffect(() => { void workbench.ai.load() }, [workbench])
  const selected = connections.items.find((item) => item.id === connections.selectedId)

  /** The width a drag starts from: the splitter reports travel since the press; left (−x) widens the pane. */
  const dragStart = useRef(0)

  if (ai.collapsed) {
    return (
      <div data-dc-ai-rail="" className="dc-panel" style={{ flex: 'none', width: 36, alignItems: 'center', paddingTop: 8 }}>
        <button type="button" className="dc-btn dc-btn-ghost" style={{ writingMode: 'vertical-rl', padding: '8px 2px' }} onClick={() => workbench.ai.setCollapsed(false)} title={t('ai.expand')} data-dc-ai-expand="">AI</button>
      </div>
    )
  }

  return (
    <div data-dc-ai-panel="" className="dc-panel" style={{ flex: 'none', width: ai.width, position: 'relative' }}>
      <Splitter orientation="vertical" label={t('ai.resize')} testId="data-dc-ai-splitter"
        style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 6, zIndex: 2 }}
        onDragStart={() => { dragStart.current = ai.width }}
        onDrag={(dx) => workbench.ai.setWidth(dragStart.current - dx)}
        onStep={(direction) => workbench.ai.setWidth(ai.width - direction * SPLITTER_STEP)} />
      <div className="dc-header" style={{ borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <span className="dc-muted" style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6 }} data-dc-ai-title="">{t('ai.title')}{selected === undefined ? '' : ` · ${selected.name}`}{selected !== undefined && <EnvTag environment={selected.environment} color={selected.color} />}</span>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => workbench.ai.setCollapsed(true)} title={t('ai.collapse')} aria-label={t('ai.collapse')} data-dc-ai-collapse="">›</button>
      </div>
      {selected === undefined && <div className="dc-muted" style={{ padding: 12 }}>{t('ai.noConnection')}</div>}
      {selected !== undefined && workbench.aiSessions === undefined && <div className="dc-muted" style={{ padding: 12 }}>{t('ai.unavailable')}</div>}
      {selected !== undefined && workbench.aiSessions !== undefined && (
        <Conversation
          t={t} report={report} renderSlot={renderSlot} SessionProvider={SessionProvider}
          connectionId={selected.id} connectionName={selected.name}
        />
      )}
    </div>
  )
}

/**
 * The connection's conversation: resolved (or created and bound) on mount; released on unmount. The
 * header's Workspace picker (M4 round 13) says where 「新对话」 creates: the pinned Workspace, else the
 * main view's (M2 finding 19); the choice is a persisted preference and never moves an existing
 * conversation.
 */
function Conversation(props: AiPanelProps & { readonly connectionId: string; readonly connectionName: string }): ReactNode {
  const { t, report, renderSlot, SessionProvider, connectionId, connectionName } = props
  const workbench = useWorkbench()
  const sessions = workbench.aiSessions!
  const aiState = useStore(workbench.ai)
  const preferences = useStore(workbench.preferences)
  const workspaces = useWorkspaces(sessions.services.workspaces)
  const bindings = aiState.bindings
  const browse = useStore(workbench.browse)
  const connections = useStore(workbench.connections)
  const [reference, setReference] = useState<SessionReferenceLike | null>(null)
  const [failure, setFailure] = useState<ErrorInfo | null>(null)
  /** Bumped by 新对话; the next open of this connection creates a fresh conversation instead of reusing. */
  const [generation, setGeneration] = useState(0)
  const freshNext = useRef(false)

  useEffect(() => {
    let alive = true
    let held: string | undefined
    const fresh = freshNext.current
    freshNext.current = false
    setFailure(null)
    setReference(null)
    // Read at creation time only: moving the picker must not recreate the conversation shown.
    sessions.open(connectionId, { fresh, workspaceId: workbench.preferences.getSnapshot().ai.workspaceId }).then(
      (next) => {
        if (!alive) { sessions.release(next.sessionId); return }
        held = next.sessionId
        setReference(next)
      },
      (error: unknown) => { if (alive) setFailure(toErrorInfo(error)) },
    )
    return () => {
      alive = false
      if (held !== undefined) sessions.release(held)
    }
  }, [sessions, connectionId, generation])

  // The conversation's database scope (M3 round 1): the connection's default, or one of its databases the
  // user picks here (an `@<connection>/<database>` mention of the primary connection sets the same thing).
  const binding = reference === null ? undefined : bindings.find((candidate) => candidate.sessionId === reference.sessionId && candidate.role === 'primary')
  const connection = connections.items.find((item) => item.id === connectionId)
  const databases = browse[connectionId]?.databases ?? []
  useEffect(() => { void workbench.browse.ensureDatabases(connectionId) }, [connectionId, workbench])
  const setDatabase = (name: string): void => {
    if (reference === null) return
    setFailure(null)
    void sessions.setDatabase(reference.sessionId, name === '' ? null : name).catch((error: unknown) => setFailure(toErrorInfo(error)))
  }
  // Comparison connections (D21): added with `@<connection>` in the composer, read-only, removable here.
  const comparisons = reference === null ? [] : workbench.ai.comparisonsOf(reference.sessionId)
  const removeComparison = (connectionIdToRemove: string): void => {
    if (reference === null) return
    setFailure(null)
    void workbench.removeConversationTarget(reference.sessionId, connectionIdToRemove).catch((error: unknown) => setFailure(toErrorInfo(error)))
  }

  return (
    <>
      <div className="dc-header" style={{ flex: 'none', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" className="dc-btn" disabled={reference === null} onClick={() => { freshNext.current = true; setGeneration((count) => count + 1) }} title={t('ai.newConversationHint')} data-dc-ai-new="">{t('ai.newConversation')}</button>
        <select
          className="dc-input"
          style={{ flex: '0 1 160px', minWidth: 0 }}
          value={preferences.ai.workspaceId}
          onChange={(event) => { void workbench.preferences.saveAi({ workspaceId: event.target.value }) }}
          disabled={workspaces.length === 0}
          title={t('ai.workspaceHint')}
          aria-label={t('ai.workspace')}
          data-dc-ai-workspace=""
        >
          <option value="">{t('ai.workspaceFollow')}</option>
          {workspaces.map((workspace) => <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.title}</option>)}
        </select>
        <select
          className="dc-input" style={{ marginLeft: 'auto', maxWidth: 160 }}
          value={binding?.database ?? ''}
          onChange={(event) => setDatabase(event.target.value)}
          disabled={reference === null}
          title={t('ai.databaseHint')}
          data-dc-ai-database=""
        >
          <option value="">{connection === undefined || connection.database === '' ? t('ai.wholeConnection') : `${connection.database}${t('editor.defaultSuffix')}`}</option>
          {databases.map((database) => <option key={database.name} value={database.name}>{database.name}</option>)}
        </select>
      </div>
      {comparisons.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: '4px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', flex: 'none', alignItems: 'center' }} data-dc-ai-comparisons={comparisons.length}>
          <span className="dc-muted">{t('ai.comparisons')}</span>
          {comparisons.map((comparison) => {
            const item = connections.items.find((candidate) => candidate.id === comparison.connectionId)
            return (
              <span key={comparison.connectionId} className="dc-pill dc-mono" style={{ padding: '1px 4px 1px 6px' }} data-dc-ai-comparison={comparison.connectionId}>
                {item === undefined ? comparison.connectionId : `@${item.name}${comparison.database === null ? '' : `/${comparison.database}`}`}
                <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 2px' }} disabled={reference === null}
                  title={t('ai.comparisonRemove')} aria-label={t('ai.comparisonRemove')} data-dc-ai-comparison-remove={comparison.connectionId}
                  onClick={() => removeComparison(comparison.connectionId)}>×</button>
              </span>
            )
          })}
        </div>
      )}
      {failure !== null && (
        <div role="alert" className="dc-error" style={{ padding: 12, whiteSpace: 'pre-wrap' }} data-dc-ai-error="">
          {t('ai.failed')} [{failure.code}] {failure.message}
        </div>
      )}
      {failure === null && reference === null && <div className="dc-muted" style={{ padding: 12 }}>{t('ai.connecting')}</div>}
      {reference !== null && (
        <SessionProvider session={reference}>
          {renderSlot('database.ai.conversation', { headline: t('ai.headline', { name: connectionName }) })}
        </SessionProvider>
      )}
    </>
  )
}
