/**
 * Connection list mirror: items come from the Host, the selected id is a local choice, form states
 * (saving/testing) are local. Secrets typed in the form go straight to the Host and are never kept.
 * Browse state (connected / error, design §4 连接管理区) comes from the Host too: the Host owns the
 * connections it holds open, so after a reload the list asks for the states that are not "disconnected".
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
}

export type FormRequest = { readonly kind: 'create' } | { readonly kind: 'edit'; readonly id: string }

export interface ConnectionsStore extends Store<ConnectionsState> {
  load(): Promise<void>
  select(id: string | null): Promise<void>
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
    browse: {}, deleteRequest: null, formRequest: null,
  })
  let lastSelected: string | null = null
  const dropped = (id: string): void => { hooks.onDropped?.(id) }
  return {
    api,
    ...store,
    async load() {
      store.update((s) => ({ ...s, phase: 'loading', error: null }))
      try {
        const [items, browse] = await Promise.all([unwrap(api.listConnections()), unwrap(api.connectionStates())])
        const selectedId = lastSelected !== null && items.some((item) => item.id === lastSelected)
          ? lastSelected
          : items[0]?.id ?? null
        lastSelected = selectedId
        store.update((s) => ({ ...s, phase: 'ready', items, selectedId, browse }))
      } catch (error) {
        store.update((s) => ({ ...s, phase: 'error', error: toErrorInfo(error) }))
      }
    },
    async select(id) {
      lastSelected = id
      store.update((s) => ({ ...s, selectedId: id }))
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
          const selectedId = s.selectedId === id ? items[0]?.id ?? null : s.selectedId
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
      store.update((s) => ({ ...s, browse: { ...s.browse, [id]: { state: 'connecting' } } }))
      try {
        const state = await unwrap(api.connect(id))
        store.update((s) => ({ ...s, browse: { ...s.browse, [id]: state } }))
        return state
      } catch (error) {
        const info = toErrorInfo(error)
        store.update((s) => ({ ...s, browse: { ...s.browse, [id]: { state: 'error', error: info } } }))
        return { state: 'error', error: info }
      }
    },
    async disconnect(id) {
      dropped(id)
      store.update((s) => {
        const { [id]: _dropped, ...browse } = s.browse
        return { ...s, browse }
      })
      await unwrap(api.disconnect(id))
    },
    isConnected(id) {
      return store.getSnapshot().browse[id]?.state === 'connected'
    },
    requestCreate() { store.update((s) => ({ ...s, formRequest: { kind: 'create' } })) },
    requestEdit(id) { store.update((s) => ({ ...s, formRequest: { kind: 'edit', id } })) },
    requestDelete(id) { store.update((s) => ({ ...s, deleteRequest: id })) },
    clearRequests() { store.update((s) => ({ ...s, formRequest: null, deleteRequest: null })) },
  }
}
