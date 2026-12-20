/**
 * The right-hand AI pane (design §4, §5.2): the selected connection's workbench conversation embedded as
 * a full DSH session (Chat view), with 新对话 / 在主会话中打开, the primary connection's database picker
 * and the comparison connections (D21) as removable chips. The conversation is created under the DBA
 * preset and bound to the connection before it is shown (design §5.2 "先 bindSession 再显示 composer");
 * switching the connection switches the conversation.
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import type { ErrorInfo } from '../../shared/index.ts'
import { toErrorInfo, useStore, type SessionReferenceLike } from '../stores/index.ts'
import { ui, EnvTag, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'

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

const SPLITTER = 6

export function AiPanel(props: AiPanelProps): ReactNode {
  const { t, report, renderSlot, SessionProvider } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const ai = useStore(workbench.ai)
  useEffect(() => { void workbench.ai.load() }, [workbench])
  const selected = connections.items.find((item) => item.id === connections.selectedId)

  const drag = useRef<{ startX: number; startWidth: number } | null>(null)
  const onSplitterDown = (event: ReactMouseEvent): void => {
    event.preventDefault()
    drag.current = { startX: event.clientX, startWidth: ai.width }
    const move = (e: MouseEvent): void => {
      if (drag.current === null) return
      workbench.ai.setWidth(drag.current.startWidth - (e.clientX - drag.current.startX))
    }
    const up = (): void => {
      drag.current = null
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  if (ai.collapsed) {
    return (
      <div data-dc-ai-rail="" className="dc-panel" style={{ flex: 'none', width: 36, borderLeft: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', alignItems: 'center', paddingTop: 8 }}>
        <button type="button" className="dc-btn dc-btn-ghost" style={{ writingMode: 'vertical-rl', padding: '8px 2px' }} onClick={() => workbench.ai.setCollapsed(false)} title={t('ai.expand')} data-dc-ai-expand="">AI</button>
      </div>
    )
  }

  return (
    <div data-dc-ai-panel="" className="dc-panel" style={{ flex: 'none', width: ai.width, position: 'relative' }}>
      <div
        data-dc-ai-splitter=""
        onMouseDown={(event) => { onSplitterDown(event) }}
        style={{ position: 'absolute', left: -SPLITTER / 2, top: 0, bottom: 0, width: SPLITTER, cursor: 'col-resize', zIndex: 2 }}
        title={t('ai.resize')}
      />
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

/** The connection's conversation: resolved (or created and bound) on mount; released on unmount. */
function Conversation(props: AiPanelProps & { readonly connectionId: string; readonly connectionName: string }): ReactNode {
  const { t, report, renderSlot, SessionProvider, connectionId, connectionName } = props
  const workbench = useWorkbench()
  const sessions = workbench.aiSessions!
  const aiState = useStore(workbench.ai)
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
    sessions.open(connectionId, { fresh }).then(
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
      <div className="dc-header" style={{ flex: 'none', gap: 6 }}>
        <button type="button" className="dc-btn" disabled={reference === null} onClick={() => { freshNext.current = true; setGeneration((count) => count + 1) }} title={t('ai.newConversationHint')} data-dc-ai-new="">{t('ai.newConversation')}</button>
        <button type="button" className="dc-btn" disabled={reference === null} onClick={() => { if (reference !== null) sessions.openInMain(reference.sessionId) }} title={t('ai.openInMainHint')} data-dc-ai-open-main="">{t('ai.openInMain')}</button>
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
