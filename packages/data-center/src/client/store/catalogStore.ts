/**
 * Target snapshots and the catalog cache (namespaces, objects, descriptions, completion schema).
 * Entries are keyed by `connection | generation | catalogEpoch | kind | key`: a reconnect (new
 * generation) or a schema change (new `catalogEpoch` from the Host) simply misses, and an epoch
 * change drops that connection's keys outright. In-flight requests are de-duplicated per key, and
 * snapshot writes carry a `Sequence` token so a late response never overwrites a newer one.
 */
import type { ObjectInfo, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import type { CatalogDescription, CatalogList, CatalogObjects, TargetRequest, TargetSnapshot } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { targetKey } from '../workbench/helpers.ts'
import { createStateStore, Sequence, withKey, withoutKey, withoutKeys, type StateStore } from './store.ts'

export type CatalogStatus = 'loading' | 'ready' | 'error'
export interface NamespaceListing {
  readonly kind: 'namespaces'
  readonly items: readonly string[]
  readonly defaultNamespace?: string
}
export type CatalogValue = NamespaceListing | CatalogObjects | CatalogDescription | CompletionSchema
export interface CatalogEntry {
  readonly status: CatalogStatus
  readonly value?: CatalogValue
  readonly error?: UiError
}
/** Completion schema for the editor: table/view names → column names inside one namespace. */
export interface CompletionSchema {
  readonly namespace: Readonly<Record<string, readonly string[]>>
  readonly defaultSchema: string | undefined
  /** Catalog entries behind `namespace`, retained so the editor can open the exact object kind/schema. */
  readonly objects: readonly ObjectInfo[]
  /** True when the namespace has more completion objects than the transport loaded. */
  readonly truncated: boolean
}

export interface CatalogState {
  readonly snapshots: Readonly<Record<string, TargetSnapshot>>
  readonly snapshotErrors: Readonly<Record<string, UiError>>
  readonly snapshotLoading: Readonly<Record<string, boolean>>
  readonly entries: Readonly<Record<string, CatalogEntry>>
}

export interface CatalogStoreDependencies {
  readonly api: Pick<DatabaseApi, 'getTargetSnapshot' | 'listNamespaces' | 'listObjects' | 'describeObject'>
}

export type CatalogKind = 'namespaces' | 'objects' | 'description' | 'completion'

export interface CatalogStore {
  readonly store: StateStore<CatalogState>
  /**
   * Returns the cached snapshot for `target`, fetching it only when none is cached (or the last
   * fetch failed). Pass `{ refresh: true }` when the caller knows the target changed (a new session
   * generation, a statement that may have changed the catalog) to fetch a fresh one. In-flight
   * fetches are shared; reads of a cached snapshot never notify subscribers.
   */
  ensureSnapshot(target: TargetRequest, options?: { readonly refresh?: boolean }): Promise<TargetSnapshot>
  snapshotOf(target: TargetRequest | undefined): TargetSnapshot | undefined
  snapshotErrorOf(target: TargetRequest): UiError | undefined
  snapshotLoading(target: TargetRequest): boolean
  namespaces(target: TargetRequest): Promise<readonly string[]>
  /** The driver-reported default namespace, used when a target has no explicit namespace. */
  defaultNamespace(target: TargetRequest): Promise<string | undefined>
  /**
   * Objects of one namespace; `kinds` (manifest `ObjectKind`s such as `table`, `sequence`,
   * `trigger`) filters server-side and keys the cache entry, so a filtered and an unfiltered list
   * of the same namespace never share an entry.
   */
  objects(target: TargetRequest, namespace: string, kinds?: readonly string[]): Promise<CatalogObjects>
  describe(target: TargetRequest, ref: ObjectRef): Promise<CatalogDescription>
  completion(target: TargetRequest): Promise<CompletionSchema>
  /** Drops every cached entry and snapshot error of a connection (after disconnect, deletion or an explicit refresh); cached snapshots stay. */
  invalidate(connectionId: string): void
  invalidateTarget(target: TargetRequest): void
}

export const EMPTY_COMPLETION: CompletionSchema = { namespace: {}, defaultSchema: undefined, objects: [], truncated: false }
/** The completion request ceiling accepted by the catalog API; schemas with thousands of tables fit whole. */
const COMPLETION_OBJECT_LIMIT = 10_000
/** Object kinds offered by SQL completion; the request stays scoped to the selected namespace. */
const COMPLETION_OBJECT_KINDS = ['table', 'view', 'materialized-view', 'sequence', 'trigger'] as const

const INITIAL: CatalogState = { snapshots: {}, snapshotErrors: {}, snapshotLoading: {}, entries: {} }

/** Cache key of one catalog entry for the generation/epoch described by `snapshot`. */
export function catalogKey(snapshot: TargetSnapshot, kind: CatalogKind, key: string): string {
  return `${snapshot.scope.connectionId}|${snapshot.generationId}|${snapshot.catalogEpoch}|${kind}|${key}`
}

/** Completion is cached per requested namespace, so two SQL tabs on one connection cannot share the wrong schema. */
export function completionCacheKey(target: TargetRequest | undefined): string {
  return JSON.stringify(target?.namespace ?? [])
}

export function objectRefKey(ref: ObjectRef): string { return JSON.stringify([ref.namespace, ref.name, ref.kind ?? null]) }

export function selectNamespaces(entry: CatalogEntry | undefined): readonly string[] {
  return entry?.status === 'ready' && entry.value !== undefined && !Array.isArray(entry.value)
    && 'kind' in entry.value && entry.value.kind === 'namespaces'
    ? (entry.value as NamespaceListing).items
    : []
}
export function selectObjects(entry: CatalogEntry | undefined): CatalogObjects | undefined {
  if (entry?.status !== 'ready' || entry.value === undefined || Array.isArray(entry.value)) return undefined
  if ('kind' in entry.value && entry.value.kind === 'namespaces') return undefined
  return 'items' in entry.value ? entry.value as CatalogObjects : undefined
}
export function selectDescription(entry: CatalogEntry | undefined): CatalogDescription | undefined {
  if (entry?.status !== 'ready' || entry.value === undefined || Array.isArray(entry.value)) return undefined
  return 'object' in entry.value ? entry.value as CatalogDescription : undefined
}

export function createCatalogStore(deps: CatalogStoreDependencies): CatalogStore {
  const state = createStateStore<CatalogState>(INITIAL)
  const snapshots = new Sequence()
  const inflight = new Map<string, Promise<unknown>>()
  const epochs = new Map<string, number>()

  const setEntry = (key: string, entry: CatalogEntry): void => {
    state.update((current) => ({ ...current, entries: withKey(current.entries, key, entry) }))
  }
  const dropEntries = (drop: (key: string) => boolean): void => {
    for (const key of [...inflight.keys()]) if (drop(key)) inflight.delete(key)
    state.update((current) => ({ ...current, entries: withoutKeys(current.entries, drop) }))
  }
  const dropSnapshot = (target: TargetRequest): void => {
    const key = targetKey(target)
    snapshots.invalidate(key)
    state.update((current) => ({ ...current, snapshots: withoutKey(current.snapshots, key), snapshotErrors: withoutKey(current.snapshotErrors, key), snapshotLoading: withoutKey(current.snapshotLoading, key) }))
  }
  /** `targetKey` is `JSON.stringify([connectionId, revision, namespace])`; a key that is not ours never matches. */
  const keyBelongsTo = (key: string, connectionId: string): boolean => {
    try { return (JSON.parse(key) as unknown[])[0] === connectionId } catch { return false }
  }
  /**
   * Forgets every snapshot error of a connection (the snapshots themselves stay: hooks only
   * refetch on a new generation / key, so dropping them would leave the toolbar on "正在读取能力…"
   * forever). A stale "target read failed" must not outlive a reconnect, a disconnect or a
   * control-plane invalidation; the next read retries on its own.
   */
  const dropConnectionSnapshotProblems = (connectionId: string): void => {
    state.update((current) => ({ ...current, snapshotErrors: withoutKeys(current.snapshotErrors, (key) => keyBelongsTo(key, connectionId)) }))
  }

  /** Runs `task` once per key: concurrent callers share the in-flight promise and the result. */
  const once = <T,>(key: string, task: () => Promise<T>): Promise<T> => {
    const running = inflight.get(key)
    if (running !== undefined) return running as Promise<T>
    const promise = task().finally(() => { if (inflight.get(key) === promise) inflight.delete(key) })
    inflight.set(key, promise)
    return promise
  }

  const ensureSnapshot = (target: TargetRequest, options: { readonly refresh?: boolean } = {}): Promise<TargetSnapshot> => {
    const key = targetKey(target)
    const running = inflight.get(key) as Promise<TargetSnapshot> | undefined
    if (running !== undefined) return running
    const current = state.get()
    const cachedSnapshot = current.snapshots[key]
    // A catalog read on an already loaded target must keep the snapshot's identity: hooks depend on
    // it, and writing a fresh object on every read re-arms their effects (an endless refetch loop).
    if (options.refresh !== true && cachedSnapshot !== undefined && current.snapshotErrors[key] === undefined) return Promise.resolve(cachedSnapshot)
    const token = snapshots.begin(key)
    state.update((current) => ({ ...current, snapshotLoading: withKey(current.snapshotLoading, key, true) }))
    const promise = (async (): Promise<TargetSnapshot> => {
      try {
        const snapshot = await deps.api.getTargetSnapshot(target)
        if (!snapshots.isCurrent(key, token)) return snapshot
        const connectionId = snapshot.scope.connectionId
        const previousEpoch = epochs.get(connectionId)
        if (previousEpoch !== undefined && previousEpoch !== snapshot.catalogEpoch) dropEntries((entryKey) => entryKey.startsWith(`${connectionId}|`))
        epochs.set(connectionId, snapshot.catalogEpoch)
        state.update((current) => ({ ...current, snapshots: withKey(current.snapshots, key, snapshot), snapshotErrors: withoutKey(current.snapshotErrors, key) }))
        return snapshot
      } catch (cause) {
        if (snapshots.isCurrent(key, token)) state.update((current) => ({ ...current, snapshotErrors: withKey(current.snapshotErrors, key, toUiError(cause)) }))
        throw cause
      } finally {
        if (snapshots.isCurrent(key, token)) state.update((current) => ({ ...current, snapshotLoading: withoutKey(current.snapshotLoading, key) }))
      }
    })()
    inflight.set(key, promise)
    const release = (): void => { if (inflight.get(key) === promise) inflight.delete(key) }
    void promise.then(release, release)
    return promise
  }

  const cached = async <T extends CatalogValue>(snapshot: TargetSnapshot, kind: CatalogKind, key: string, load: () => Promise<T>): Promise<T> => {
    const entryKey = catalogKey(snapshot, kind, key)
    const existing = state.get().entries[entryKey]
    if (existing?.status === 'ready') return existing.value as T
    return once(entryKey, async () => {
      setEntry(entryKey, { status: 'loading' })
      try {
        const value = await load()
        setEntry(entryKey, { status: 'ready', value })
        return value
      } catch (cause) {
        setEntry(entryKey, { status: 'error', error: toUiError(cause) })
        throw cause
      }
    })
  }

  const namespaceListing = async (target: TargetRequest): Promise<NamespaceListing> => {
    const snapshot = await ensureSnapshot(target)
    return cached(snapshot, 'namespaces', '', async (): Promise<NamespaceListing> => {
      const listing: CatalogList = await deps.api.listNamespaces({ target })
      return {
        kind: 'namespaces',
        items: listing.items,
        ...(listing.defaultNamespace === undefined || listing.defaultNamespace === '' ? {} : { defaultNamespace: listing.defaultNamespace }),
      }
    })
  }
  const namespaces = async (target: TargetRequest): Promise<readonly string[]> => {
    return (await namespaceListing(target)).items
  }
  const objects = async (target: TargetRequest, namespace: string, kinds?: readonly string[]): Promise<CatalogObjects> => {
    const snapshot = await ensureSnapshot(target)
    const filter = kinds === undefined || kinds.length === 0 ? undefined : [...kinds].sort()
    return cached(snapshot, 'objects', filter === undefined ? namespace : `${namespace}|${filter.join(',')}`, () => deps.api.listObjects({
      target, namespace: namespace === '' ? [] : [namespace], limit: 5000, ...(filter === undefined ? {} : { kinds: filter }),
    }))
  }
  const describe = async (target: TargetRequest, ref: ObjectRef): Promise<CatalogDescription> => {
    const snapshot = await ensureSnapshot(target)
    return cached(snapshot, 'description', objectRefKey(ref), () => deps.api.describeObject({ target, object: ref }))
  }
  const completion = async (target: TargetRequest): Promise<CompletionSchema> => {
    const snapshot = await ensureSnapshot(target)
    return cached(snapshot, 'completion', completionCacheKey(target), async () => {
      let namespaceName = target.namespace?.[0]
      if (namespaceName === undefined || namespaceName === '') namespaceName = (await namespaceListing(target)).defaultNamespace
      if (namespaceName === undefined) namespaceName = (await namespaces(target))[0]
      if (namespaceName === undefined) return EMPTY_COMPLETION
      const listed = await deps.api.listObjects({
        target,
        namespace: [namespaceName],
        limit: COMPLETION_OBJECT_LIMIT,
        kinds: [...COMPLETION_OBJECT_KINDS],
      })
      const objects: Record<string, readonly string[]> = {}
      const candidates = listed.items.filter((object) => COMPLETION_OBJECT_KINDS.some((kind) => kind === object.kind))
      // Completion needs names only. Columns stay empty here and EditorArea describes one table
      // on demand when its qualifier (`table.` or `alias.`) is typed.
      for (const object of candidates) objects[object.name] = []
      return { namespace: objects, defaultSchema: namespaceName, objects: listed.items, truncated: listed.truncated === true }
    })
  }

  return {
    store: state,
    ensureSnapshot,
    snapshotOf: (target) => (target === undefined ? undefined : state.get().snapshots[targetKey(target)]),
    snapshotErrorOf: (target) => state.get().snapshotErrors[targetKey(target)],
    snapshotLoading: (target) => state.get().snapshotLoading[targetKey(target)] === true,
    namespaces,
    defaultNamespace: async (target) => (await namespaceListing(target)).defaultNamespace,
    objects,
    describe,
    completion,
    /** Drops every cached entry and snapshot error of a connection (after disconnect, deletion or an explicit refresh); cached snapshots stay. */
    invalidate: (connectionId) => { dropEntries((key) => key.startsWith(`${connectionId}|`)); dropConnectionSnapshotProblems(connectionId) },
    invalidateTarget: (target) => {
      const connectionId = target.connectionId
      dropEntries((key) => key.startsWith(`${connectionId}|`))
      dropSnapshot(target)
    },
  }
}
