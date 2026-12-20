/**
 * Connection list mirror: items come from the Host, the selected id is a local choice, form states
 * (saving/testing) are local. Secrets typed in the form go straight to the Host and are never kept.
 * Browse state (connected / error, design §4 连接管理区) comes from the Host too: the Host owns the
 * connections it holds open, so after a reload the list asks for the states that are not "disconnected".
 * Nothing is selected until the user chooses (M3 round 12): the toolbar's picker starts on its
 * placeholder, and choosing a connection — there, on a row, or by saving one — opens it (`activate`).
 */
import type { BrowseState, ConnectionInput, ConnectionView, ErrorInfo, ServerInfo } from '../../shared/index.ts'
import { RemoteFailure, unwrap, type DatabaseApi } from '../remote/index.ts'
import { createStore, type Store } from './snapshot.ts'

export type TestState =
  | { readonly state: 'idle' }
  | { readonly state: 'running' }
  | { readonly state: 'ok'; readonly info: ServerInfo }
  | { readonly state: 'error'; readonly error: ErrorInfo }

export interface ConnectionsState {
  readonly phase: 'idle' | 'loading' | 'ready' | 'error'
  readonly items: readonly ConnectionView[]
  readonly selectedId: string | null
  readonly saving: boolean
  readonly test: TestState
  readonly error: ErrorInfo | null
  /** Browse state per connection id; an absent id is "disconnected". */
  readonly browse: Readonly<Record<string, BrowseState>>
  /** The panel should open the create/edit form (context-menu actions, footer buttons). */
  readonly deleteRequest: string | null
  readonly formRequest: FormRequest | null
  /** The list's search text (M4 round 5, D27): filters the rows by name / address / user / database / environment. */
  readonly query: string
}

export type FormRequest = { readonly kind: 'create' } | { readonly kind: 'edit'; readonly id: string }

/**
 * The rows a search text leaves (pure, D27): the text is split on whitespace into words that must all
 * match (AND), each case-insensitively against the name, host, port, user, database and environment.
 * An empty query leaves the list as it is.
 */
export function filterConnections<T extends Pick<ConnectionView, 'name' | 'host' | 'port' | 'user' | 'database' | 'environment'>>(items: readonly T[], query: string): readonly T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter((word) => word !== '')
  if (words.length === 0) return items
  return items.filter((item) => {
    const haystack = `${item.name}\n${item.host}\n${String(item.port)}\n${item.user}\n${item.database}\n${item.environment}`.toLowerCase()
    return words.every((word) => haystack.includes(word))
  })
}

export interface ConnectionsStore extends Store<ConnectionsState> {
  load(): Promise<void>
  select(id: string | null): Promise<void>
  /**
   * Makes `id` the working connection and opens it when it is not open (M3 round 12): the toolbar's
   * picker, a click on a row and a freshly saved connection all go through here, so choosing a
   * connection is connecting it; two gestures in a row share one dial.
   */
  activate(id: string): Promise<BrowseState>
  save(input: ConnectionInput, password?: string): Promise<ConnectionView>
  remove(id: string): Promise<void>
  test(input: ConnectionInput, password?: string): Promise<void>
  resetTest(): void
  connect(id: string): Promise<BrowseState>
  disconnect(id: string): Promise<void>
  /** Whether the Host holds a browse connection open for `id` right now. */
  isConnected(id: string): boolean
  requestCreate(): void
  requestEdit(id: string): void
  requestDelete(id: string): void
  clearRequests(): void
  /** Sets the list's search text (D27). */
  setQuery(query: string): void
  /** The rows the current search text leaves, in list order. */
  filtered(): readonly ConnectionView[]
  readonly api: DatabaseApi
}

export function toErrorInfo(error: unknown): ErrorInfo {
  if (error instanceof RemoteFailure) return { code: error.code, message: error.message, details: error.details }
  return { code: 'remote/unknown', message: error instanceof Error ? error.message : String(error), details: {} }
}

/** `[code] message (host:port)` — the target is appended when the adapter dialled one (auth/refused/timeout). */
export function errorText(info: ErrorInfo): string {
  const { host, port } = info.details as { host?: unknown; port?: unknown }
  const target = typeof host === 'string' && (typeof port === 'number' || typeof port === 'string') ? ` (${host}:${port})` : ''
  return `[${info.code}] ${info.message}${target}`
}

export function createConnectionsStore(api: DatabaseApi, hooks: { readonly onDropped?: (id: string) => void } = {}): ConnectionsStore {
  const store = createStore<ConnectionsState>({
    phase: 'idle', items: [], selectedId: null, saving: false, test: { state: 'idle' }, error: null,
    browse: {}, deleteRequest: null, formRequest: null, query: '',
  })
  let lastSelected: string | null = null
  const dropped = (id: string): void => { hooks.onDropped?.(id) }
  /** One dial per connection at a time: a click and a double-click, or a pick while connecting, share it. */
  const dials = new Map<string, Promise<BrowseState>>()
  /** The dial a connection currently runs; a disconnect drops it, so a late result knows it was superseded. */
  const tokens = new Map<string, symbol>()
  const isConnected = (id: string): boolean => store.getSnapshot().browse[id]?.state === 'connected'
  const select = async (id: string | null): Promise<void> => {
    lastSelected = id
    store.update((s) => ({ ...s, selectedId: id }))
  }
  const dial = (id: string): Promise<BrowseState> => {
    const inFlight = dials.get(id)
    if (inFlight !== undefined) return inFlight
    store.update((s) => ({ ...s, browse: { ...s.browse, [id]: { state: 'connecting' } } }))
    const token = Symbol(id)
    const attempt: Promise<BrowseState> = (async (): Promise<BrowseState> => {
      try {
        const state = await unwrap(api.connect(id))
        // A disconnect that came while this dial was out supersedes it; the Host side is closed in disconnect().
        if (tokens.get(id) === token) store.update((s) => ({ ...s, browse: { ...s.browse, [id]: state } }))
        return state
      } catch (error) {
        const info = toErrorInfo(error)
        if (tokens.get(id) === token) store.update((s) => ({ ...s, browse: { ...s.browse, [id]: { state: 'error', error: info } } }))
        return { state: 'error', error: info }
      } finally {
        if (tokens.get(id) === token) {
          tokens.delete(id)
          dials.delete(id)
        }
      }
    })()
    dials.set(id, attempt)
    tokens.set(id, token)
    return attempt
  }
  return {
    api,
    ...store,
    async load() {
      store.update((s) => ({ ...s, phase: 'loading', error: null }))
      try {
        const [items, browse] = await Promise.all([unwrap(api.listConnections()), unwrap(api.connectionStates())])
        // Nothing is chosen until the user picks; a reload keeps the choice only while it still exists.
        const selectedId = lastSelected !== null && items.some((item) => item.id === lastSelected) ? lastSelected : null
        lastSelected = selectedId
        store.update((s) => ({ ...s, phase: 'ready', items, selectedId, browse }))
      } catch (error) {
        store.update((s) => ({ ...s, phase: 'error', error: toErrorInfo(error) }))
      }
    },
    async select(id) {
      await select(id)
    },
    async activate(id) {
      await select(id)
      return isConnected(id) ? store.getSnapshot().browse[id]! : dial(id)
    },
    async save(input, password) {
      store.update((s) => ({ ...s, saving: true, error: null }))
      try {
        const saved = await unwrap(api.saveConnection(input, password))
        lastSelected = saved.id
        store.update((s) => {
          const others = s.items.filter((item) => item.id !== saved.id)
          const { [saved.id]: _dropped, ...browse } = s.browse
          return { ...s, saving: false, items: [...others, saved].sort((a, b) => a.name.localeCompare(b.name)), selectedId: saved.id, browse }
        })
        dropped(saved.id)
        // The form closes at once; the new or edited connection opens in the background (the row's dot follows).
        void dial(saved.id)
        return saved
      } catch (error) {
        store.update((s) => ({ ...s, saving: false, error: toErrorInfo(error) }))
        throw error
      }
    },
    async remove(id) {
      try {
        await unwrap(api.deleteConnection(id))
        dropped(id)
        store.update((s) => {
          const items = s.items.filter((item) => item.id !== id)
          const selectedId = s.selectedId === id ? null : s.selectedId
          lastSelected = selectedId
          const { [id]: _dropped, ...browse } = s.browse
          return { ...s, items, selectedId, browse }
        })
      } catch (error) {
        store.update((s) => ({ ...s, error: toErrorInfo(error) }))
        throw error
      }
    },
    async test(input, password) {
      store.update((s) => ({ ...s, test: { state: 'running' } }))
      try {
        const info = await unwrap(api.testConnection(input, password))
        store.update((s) => ({ ...s, test: { state: 'ok', info } }))
      } catch (error) {
        store.update((s) => ({ ...s, test: { state: 'error', error: toErrorInfo(error) } }))
      }
    },
    resetTest() {
      store.update((s) => (s.test.state === 'idle' ? s : { ...s, test: { state: 'idle' } }))
    },
    async connect(id) {
      return dial(id)
    },
    async disconnect(id) {
      const superseded = dials.get(id)
      dials.delete(id)
      tokens.delete(id)
      dropped(id)
      store.update((s) => {
        const { [id]: _dropped, ...browse } = s.browse
        return { ...s, browse }
      })
      await unwrap(api.disconnect(id))
      // A dial that was still out lands after this disconnect on the Host: close what it opened.
      if (superseded !== undefined) {
        void superseded.then((state) => (state.state === 'connected' ? unwrap(api.disconnect(id)).catch(() => undefined) : undefined))
      }
    },
    isConnected(id) {
      return isConnected(id)
    },
    requestCreate() { store.update((s) => ({ ...s, formRequest: { kind: 'create' } })) },
    requestEdit(id) { store.update((s) => ({ ...s, formRequest: { kind: 'edit', id } })) },
    requestDelete(id) { store.update((s) => ({ ...s, deleteRequest: id })) },
    clearRequests() { store.update((s) => ({ ...s, formRequest: null, deleteRequest: null })) },
    setQuery(query) { store.update((s) => (s.query === query ? s : { ...s, query })) },
    filtered() {
      const { items, query } = store.getSnapshot()
      return filterConnections(items, query)
    },
  }
}
