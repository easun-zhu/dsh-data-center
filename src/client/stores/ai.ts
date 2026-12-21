/**
 * AI panel state (design §5.2, §12 `ai`): the Host's conversation → connection bindings mirrored
 * read-only, plus the panel's own layout (width, collapsed). The conversation a connection shows is
 * the primary binding with the latest `boundAt`; comparison bindings (D21, `@` mentions) belong to a
 * conversation and never switch the panel. Nothing here decides anything the Host decides.
 */
import type { ErrorInfo, SessionBinding } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { toErrorInfo } from './connections.ts'
import { createStore, type Store } from './snapshot.ts'

export const AI_PANEL_WIDTH = { min: 320, default: 420, max: 880 } as const

export interface AiState {
  readonly bindings: readonly SessionBinding[]
  readonly phase: 'idle' | 'loading' | 'ready' | 'error'
  readonly error: ErrorInfo | null
  readonly width: number
  readonly collapsed: boolean
  /** Set by 新对话: the panel creates a fresh bound conversation for this connection and clears it. */
  readonly newConversationFor: string | null
}

export interface AiStore extends Store<AiState> {
  load(): Promise<void>
  /** Records a binding just written on the Host (one row per conversation and connection) without a reload. */
  adopt(binding: SessionBinding): void
  forget(sessionId: string): void
  /** Drops one comparison row after the Host removed it. */
  forgetConnection(sessionId: string, connectionId: string): void
  /** The conversation to show for a connection: its most recently bound primary session. */
  latestSession(connectionId: string): string | undefined
  /** The comparison connections a conversation holds (D21), in binding order. */
  comparisonsOf(sessionId: string): readonly SessionBinding[]
  setWidth(px: number): void
  setCollapsed(collapsed: boolean): void
  requestNewConversation(connectionId: string): void
  consumeNewConversation(): string | null
}

export function createAiStore(api: DatabaseApi): AiStore {
  const store = createStore<AiState>({
    bindings: [], phase: 'idle', error: null, width: AI_PANEL_WIDTH.default, collapsed: false, newConversationFor: null,
  })
  return {
    ...store,
    async load() {
      store.update((s) => ({ ...s, phase: 'loading', error: null }))
      try {
        const bindings = await unwrap(api.sessionBindings())
        store.update((s) => ({ ...s, phase: 'ready', bindings }))
      } catch (error) {
        store.update((s) => ({ ...s, phase: 'error', error: toErrorInfo(error) }))
      }
    },
    adopt(binding) {
      store.update((s) => ({
        ...s,
        phase: 'ready',
        bindings: [...s.bindings.filter((candidate) => candidate.sessionId !== binding.sessionId || candidate.connectionId !== binding.connectionId), binding],
        newConversationFor: s.newConversationFor === binding.connectionId ? null : s.newConversationFor,
      }))
    },
    forget(sessionId) {
      store.update((s) => ({ ...s, bindings: s.bindings.filter((candidate) => candidate.sessionId !== sessionId) }))
    },
    forgetConnection(sessionId, connectionId) {
      store.update((s) => ({ ...s, bindings: s.bindings.filter((candidate) => candidate.sessionId !== sessionId || candidate.connectionId !== connectionId) }))
    },
    latestSession(connectionId) {
      let best: SessionBinding | undefined
      for (const binding of store.getSnapshot().bindings) {
        if (binding.connectionId !== connectionId || binding.role !== 'primary') continue
        if (best === undefined || binding.boundAt > best.boundAt) best = binding
      }
      return best?.sessionId
    },
    comparisonsOf(sessionId) {
      return store.getSnapshot().bindings.filter((binding) => binding.sessionId === sessionId && binding.role === 'comparison')
    },
    setWidth(px) {
      const width = Math.min(AI_PANEL_WIDTH.max, Math.max(AI_PANEL_WIDTH.min, Math.round(px)))
      store.update((s) => (s.width === width ? s : { ...s, width }))
    },
    setCollapsed(collapsed) { store.update((s) => ({ ...s, collapsed })) },
    requestNewConversation(connectionId) { store.update((s) => ({ ...s, newConversationFor: connectionId })) },
    consumeNewConversation() {
      const pending = store.getSnapshot().newConversationFor
      if (pending !== null) store.update((s) => ({ ...s, newConversationFor: null }))
      return pending
    },
  }
}

/* ---------- workbench conversations (design §5.2, D15 / D21) ---------- */

export const DBA_PRESET = 'database-dba'

/** The retain options of a workbench-held conversation: keep the event connection and the transcript facet (S0/S2). */
export const RETAIN: { readonly source: string; readonly facets: Readonly<Record<string, true>> } = Object.freeze({ source: 'database', facets: Object.freeze({ conversation: true }) })

/** The slice of DSH's SessionReference the panel uses. */
export interface SessionReferenceLike {
  readonly sessionId: string
  readonly ready: Promise<unknown>
  release(): void
}

/** The DSH client services the conversations need; supplied by the entry when they are mounted. */
export interface AiSessionServices {
  readonly sessions: {
    create(options: { workspaceId?: string; agentPreset?: string }): Promise<string>
    retain(sessionId: string, options: { source: string; facets: Readonly<Record<string, true>> }): SessionReferenceLike
    /** The session-scoped context (DSH's `sessions.scope`); 「发给 AI」 reads the conversation's draft editor through it. */
    scope?(sessionId: string): { get(name: string): unknown } | undefined
  }
  readonly uiWorkspace: { openSession(sessionId: string): void }
  /**
   * DSH's Workspace registry as the pane's picker needs it: the Workspaces (id and title) as a live
   * snapshot; undefined when the service is not mounted.
   */
  readonly workspaces?: WorkspaceSourceLike
  /**
   * The Workspace a new conversation joins: `pinned` while that Workspace still exists (the pane's
   * choice, M4 round 13), else the workspace the user is looking at (M2 finding 19: the one holding the
   * main view's current session, else the most recently used one); undefined when there is none.
   */
  preferredWorkspaceId(pinned?: string): string | undefined
}

/** The slice of DSH's `workspaces.list` the picker reads (subscribe is optional for older runtimes). */
export interface WorkspaceSourceLike {
  getSnapshot(): readonly { readonly workspaceId: string; readonly title: string }[]
  subscribe?(listener: () => void): () => void
}

/**
 * Workbench conversations: one DSH session per conversation, created under the DBA preset and bound to
 * exactly one primary connection for life. Which conversation a connection shows comes from the Host's
 * binding table (latest primary `boundAt`), never from a client-only preference, so a reload lands on
 * the same one. Comparison connections (D21) are added from any composer through the `@` mention source
 * (`stores/mention.ts`), which calls the same Host methods as the panel.
 */
export class AiSessions {
  readonly #services: AiSessionServices
  readonly #api: DatabaseApi
  readonly #store: AiStore
  readonly #retained = new Map<string, SessionReferenceLike>()

  constructor(deps: { readonly services: AiSessionServices; readonly api: DatabaseApi; readonly store: AiStore }) {
    this.#services = deps.services
    this.#api = deps.api
    this.#store = deps.store
  }

  /** The DSH client services behind the conversations; 「发给 AI」 quotes into a draft through them. */
  get services(): AiSessionServices {
    return this.#services
  }

  /**
   * The conversation to show for a connection: its latest bound session, or — with `fresh`, or when
   * none is bound — a new session under the DBA preset in the Workspace `workspaceId` names ('' or a
   * Workspace that no longer exists: the main view's, see `preferredWorkspaceId`), bound to the
   * connection before it is shown.
   */
  async open(connectionId: string, options: { readonly fresh?: boolean; readonly workspaceId?: string } = {}): Promise<SessionReferenceLike> {
    if (options.fresh !== true) {
      const existing = this.#store.latestSession(connectionId)
      if (existing !== undefined) return this.retain(existing)
    }
    const workspaceId = this.#services.preferredWorkspaceId(options.workspaceId)
    const sessionId = await this.#services.sessions.create({ ...(workspaceId === undefined ? {} : { workspaceId }), agentPreset: DBA_PRESET })
    // The Gateway insists on every declared parameter: the database (null = the connection's default) is passed explicitly.
    const binding = await unwrap(this.#api.bindSession(sessionId, connectionId, null))
    this.#store.adopt(binding)
    return this.retain(sessionId)
  }

  retain(sessionId: string): SessionReferenceLike {
    let reference = this.#retained.get(sessionId)
    if (reference === undefined) {
      reference = this.#services.sessions.retain(sessionId, RETAIN)
      this.#retained.set(sessionId, reference)
    }
    return reference
  }

  release(sessionId: string): void {
    const reference = this.#retained.get(sessionId)
    if (reference === undefined) return
    this.#retained.delete(sessionId)
    reference.release()
  }

  /** 「在主会话中打开」: the same conversation in DSH's main view. */
  openInMain(sessionId: string): void {
    this.#services.uiWorkspace.openSession(sessionId)
  }

  /** Narrows or widens the conversation's primary connection to one database (M3 round 1); the Host's answer replaces the mirror. */
  async setDatabase(sessionId: string, database: string | null): Promise<SessionBinding> {
    const binding = await unwrap(this.#api.setSessionDatabase(sessionId, database, null))
    this.#store.adopt(binding)
    return binding
  }

  dispose(): void {
    for (const sessionId of [...this.#retained.keys()]) this.release(sessionId)
  }
}
