/**
 * Connections, driver catalog and the Host's connection sessions. Every async writer carries a
 * per-connection `Sequence` token: a `connect` response that lands after `disconnect` (or after a
 * newer connect for the same connection) is dropped instead of resurrecting a session the user
 * already closed. Session refreshes (bootstrap, control invalidation) keep object identity while
 * the Host view is unchanged, so a refresh re-renders nobody.
 */
import type { BootstrapView, ConnectionSessionView, ConnectionView, DriverCatalogView } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { connectionIdOf } from '../ids.ts'
import { t } from '../i18n.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { createStateStore, createEmitter, retainRecord, Sequence, withKey, withoutKey, type Emitter, type StateStore } from './store.ts'
import type { UiStore } from './uiStore.ts'

export const EMPTY_DRIVERS: DriverCatalogView = { apiVersion: 3, packs: [] }

export interface ConnectionsState {
  readonly drivers: DriverCatalogView
  readonly connections: readonly ConnectionView[]
  readonly sessions: Readonly<Record<string, ConnectionSessionView>>
  readonly connecting: Readonly<Record<string, boolean>>
  readonly errors: Readonly<Record<string, UiError>>
  readonly booting: boolean
  /** A bootstrap completed; the shell may start the control watch and persist the workspace. */
  readonly ready: boolean
  readonly fatal: UiError | undefined
}

export interface ConnectionsStoreDependencies {
  readonly api: Pick<DatabaseApi, 'bootstrap' | 'listConnections' | 'listConnectionSessions' | 'connectConnection' | 'disconnectConnection'>
  readonly ui: Pick<UiStore, 'confirm' | 'notify'>
  /** Every successful bootstrap; the composer applies preferences and restores the workspace from it. */
  readonly onBootstrap?: (boot: BootstrapView) => void
}

export interface ConnectionsStore {
  readonly store: StateStore<ConnectionsState>
  /** Fetches drivers + connections + the bootstrap view, then the Host sessions. Failures land in `fatal`. */
  bootstrap(): Promise<void>
  /** Re-reads the connection list; removed connections are reported through `onRemoved`. */
  reload(): Promise<void>
  /** Installs a driver catalog freshly answered by the Host (settings load / unload, no bootstrap). */
  setDrivers(drivers: DriverCatalogView): void
  connect(id: string, expectedRevision?: number): Promise<boolean>
  /** Asks through the shared confirm dialog, then closes the Host session and reports `onDisconnected`. */
  disconnect(id: string): Promise<void>
  refreshSessions(): Promise<void>
  connectionOf(id: string): ConnectionView | undefined
  sessionOf(id: string): ConnectionSessionView | undefined
  readonly onRemoved: Emitter<readonly ConnectionView[]>
  readonly onDisconnected: Emitter<string>
}

// `booting` starts true so the shell shows its loading state before the bootstrap effect runs.
const INITIAL: ConnectionsState = { drivers: EMPTY_DRIVERS, connections: [], sessions: {}, connecting: {}, errors: {}, booting: true, ready: false, fatal: undefined }

function sameSession(left: ConnectionSessionView | undefined, right: ConnectionSessionView): boolean {
  return left !== undefined && left.state === right.state && left.generationId === right.generationId && left.connectedAt === right.connectedAt
    && left.lastUsedAt === right.lastUsedAt && left.expiresAt === right.expiresAt && left.busy === right.busy
}

export function connectionStateOf(connection: ConnectionView | undefined, state: Pick<ConnectionsState, 'sessions' | 'connecting' | 'errors'>): 'connected' | 'connecting' | 'error' | 'disconnected' {
  if (connection === undefined || connection.driverInstalled === false) return 'disconnected'
  if (state.sessions[connection.id] !== undefined) return 'connected'
  if (state.connecting[connection.id] === true) return 'connecting'
  if (state.errors[connection.id] !== undefined) return 'error'
  return 'disconnected'
}

export function createConnectionsStore(deps: ConnectionsStoreDependencies): ConnectionsStore {
  const state = createStateStore<ConnectionsState>(INITIAL)
  const sequence = new Sequence()
  const inflight = new Map<string, Promise<boolean>>()
  const onRemoved = createEmitter<readonly ConnectionView[]>()
  const onDisconnected = createEmitter<string>()
  const keyOf = (id: string): string => `connection:${id}`

  const applyConnections = (next: readonly ConnectionView[]): void => {
    const previous = state.get().connections
    const live = new Set<string>(next.map((connection) => connection.id))
    state.update((current) => {
      const prune = <T,>(record: Readonly<Record<string, T>>): Readonly<Record<string, T>> => {
        const stale = Object.keys(record).some((id) => !live.has(id))
        return stale ? Object.fromEntries(Object.entries(record).filter(([id]) => live.has(id))) : record
      }
      const sessions = prune(current.sessions)
      const errors = prune(current.errors)
      const connecting = prune(current.connecting)
      if (sessions === current.sessions && errors === current.errors && connecting === current.connecting && current.connections === next) return current
      return { ...current, connections: next, sessions, errors, connecting }
    })
    const gone = previous.filter((connection) => !live.has(connection.id))
    if (gone.length > 0) onRemoved.emit(gone)
  }

  const applySessions = (items: readonly ConnectionSessionView[]): void => {
    state.update((current) => {
      const next: Record<string, ConnectionSessionView> = {}
      for (const item of items) {
        const previous = current.sessions[item.connectionId]
        next[item.connectionId] = sameSession(previous, item) ? previous! : item
      }
      const sessions = retainRecord(current.sessions, next)
      let errors = current.errors
      for (const item of items) if (item.connectionId in errors) errors = withoutKey(errors, item.connectionId)
      if (sessions === current.sessions && errors === current.errors) return current
      return { ...current, sessions, errors }
    })
  }

  const refreshSessions = async (): Promise<void> => {
    try { applySessions(await deps.api.listConnectionSessions()) } catch { /* the next explicit action reports connectivity errors */ }
  }

  const connect = (id: string, expectedRevision?: number): Promise<boolean> => {
    const known = state.get().connections.find((candidate) => candidate.id === id)
    if (known === undefined || known.driverInstalled === false) return Promise.resolve(false)
    const running = inflight.get(id)
    if (running !== undefined) return running
    const key = keyOf(id)
    const token = sequence.begin(key)
    const revision = expectedRevision ?? known.revision
    state.update((current) => ({ ...current, connecting: withKey(current.connecting, id, true) }))
    const task = (async (): Promise<boolean> => {
      try {
        const view = await deps.api.connectConnection(connectionIdOf(id), revision)
        // A disconnect (or a newer connect) began a newer token while this response was in flight: drop it.
        if (!sequence.isCurrent(key, token)) return false
        state.update((current) => ({ ...current, sessions: withKey(current.sessions, view.connectionId, view), errors: withoutKey(current.errors, id) }))
        return true
      } catch (cause) {
        if (!sequence.isCurrent(key, token)) return false
        const error = toUiError(cause)
        if (!error.code.endsWith('cancelled') && !error.code.endsWith('shutdown')) state.update((current) => ({ ...current, errors: withKey(current.errors, id, error) }))
        return false
      } finally {
        // Only the attempt that still owns the token may clear its flags; a newer attempt owns them now.
        if (sequence.isCurrent(key, token)) {
          inflight.delete(id)
          state.update((current) => ({ ...current, connecting: withoutKey(current.connecting, id) }))
        }
      }
    })()
    inflight.set(id, task)
    return task
  }

  const disconnect = async (id: string): Promise<void> => {
    const known = state.get().connections.find((candidate) => candidate.id === id)
    if (known === undefined) return
    const accepted = await deps.ui.confirm({
      title: t('断开连接「{name}」？', { name: known.name }), confirmLabel: t('断开'), cancelLabel: t('取消'), danger: true,
      lines: [t('将关闭保留的浏览连接，并取消运行中的查询、回滚未提交事务、结束未取完的结果与导出任务。'), t('保存的连接配置和凭据不会被删除，之后仍可重新连接。')],
    })
    if (!accepted) return
    // Invalidate any in-flight connect before the RPC so its late response cannot bring the session back.
    const key = keyOf(id)
    const token = sequence.begin(key)
    inflight.delete(id)
    try {
      await deps.api.disconnectConnection(connectionIdOf(id))
    } catch (cause) {
      if (sequence.isCurrent(key, token)) state.update((current) => ({ ...current, errors: withKey(current.errors, id, toUiError(cause)) }))
      return
    }
    if (!sequence.isCurrent(key, token)) return
    state.update((current) => ({ ...current, sessions: withoutKey(current.sessions, id), errors: withoutKey(current.errors, id), connecting: withoutKey(current.connecting, id) }))
    onDisconnected.emit(id)
    deps.ui.notify(t('已断开连接「{name}」。保存的连接配置仍然保留。', { name: known.name }))
  }

  return {
    store: state,
    onRemoved,
    onDisconnected,
    bootstrap: async () => {
      state.update((current) => ({ ...current, booting: true, fatal: undefined }))
      try {
        const boot = await deps.api.bootstrap()
        applyConnections(boot.connections)
        state.update((current) => ({ ...current, drivers: boot.drivers }))
        deps.onBootstrap?.(boot)
        await refreshSessions()
        state.update((current) => ({ ...current, ready: true }))
      } catch (cause) {
        state.update((current) => ({ ...current, fatal: toUiError(cause) }))
      } finally {
        state.update((current) => ({ ...current, booting: false }))
      }
    },
    reload: async () => { applyConnections(await deps.api.listConnections()) },
    setDrivers: (drivers) => { state.update((current) => (current.drivers === drivers ? current : { ...current, drivers })) },
    connect,
    disconnect,
    refreshSessions,
    connectionOf: (id) => state.get().connections.find((candidate) => candidate.id === id),
    sessionOf: (id) => state.get().sessions[id],
  }
}
