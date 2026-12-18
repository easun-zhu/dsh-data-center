/**
 * The AI panel's session-scoped child slot (design §5.1 `database.ai.conversation`): the Chat view
 * only, shown through DSH's shared `conversation.content` factory in its `embedded` variant — the
 * forge Review page's way (S0/S2) — but without the blank-session hero: in a narrow side pane the
 * hero chrome (brand mark, headline, workspace row) plus the composer fill the whole height, and the
 * scroll body's `justify-content: center` then pushes the transcript's first rows above the reachable
 * scroll origin — which is how a `/db` outcome went unseen (M2 finding 28). Here the transcript sits
 * at the top and the composer docks at the bottom from the first event on.
 */
import { useEffect, useRef, type ReactNode } from 'react'
import type { Translate } from '../views/index.ts'
import { ErrorBoundary } from './ErrorBoundary.tsx'

/** Session-scoped grandchild: the Chat view only (no transcript list, no workspace chrome). */
function ChatOnlyView(props: { readonly renderSlot: (name: string, props?: unknown) => ReactNode }): ReactNode {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

/** The session-scope standard kit the slot hands down (DSH's own types are merged by its UI packages). */
export interface EmbeddedConversationProps {
  readonly t: Translate
  readonly report: (message: string) => void
  readonly sessionId: string
  readonly useSession: (selector: (value: unknown) => unknown) => unknown
  readonly useConversation: (selector: (value: unknown) => unknown) => unknown
  readonly useSessions: (selector: (state: unknown) => unknown) => unknown
  readonly renderFactorySlot: (name: string, props: unknown, options?: unknown) => ReactNode
  /** Owner prop: the panel's headline (unused without the hero; kept for the factory contract). */
  readonly headline?: ReactNode
}

export function EmbeddedConversation(props: EmbeddedConversationProps): ReactNode {
  const { sessionId, useSession, useSessions, renderFactorySlot, report } = props
  const session = useSession((value) => value) as { blank?: boolean; promptAttempted?: boolean; openState?: string } | undefined
  const blankSummary = useSessions((state) => (state as { byId?: Record<string, { blank?: boolean }> } | undefined)?.byId?.[sessionId]?.blank)
  // While a blank conversation is still replaying its (empty) history the composer stays hidden, as in
  // the main view; afterwards the transcript starts at the top whatever the session's blank state.
  const settling = !session?.promptAttempted && session?.openState === 'loading' && blankSummary !== true
  const phase = settling ? 'settling' : 'active'
  const reported = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (reported.current === phase) return
    reported.current = phase
    report(`ai conversation ${sessionId}: phase=${phase}`)
  }, [phase, report, sessionId])
  return (
    <div data-dc-ai-conversation={sessionId} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero: false }, { slots: { views: ChatOnlyView } })}
    </div>
  )
}

/** The registered entry: every slot entry carries its own error boundary (S0/S2 hard requirement). */
export function EmbeddedConversationEntry(props: EmbeddedConversationProps): ReactNode {
  return (
    <ErrorBoundary t={props.t} report={props.report}>
      <EmbeddedConversation {...props} />
    </ErrorBoundary>
  )
}
