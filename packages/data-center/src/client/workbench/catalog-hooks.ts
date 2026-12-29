/**
 * React bindings for the catalog store. Each hook reads its slice from the store and triggers the
 * matching load when the target's snapshot is ready and the capability is supported; the load
 * itself is cached and de-duplicated by the store, so re-renders and tab switches cost no RPC.
 */
import { useEffect, useMemo, useRef } from 'react'
import type { ObjectDescription, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import type { CatalogObjects, TargetRequest, TargetSnapshot } from '../../shared/types.ts'
import { FEATURE_SLICES, type CoreFeatureId } from '../../shared/features.ts'
import type { UiError } from '../api.ts'
import { useStoreSelector } from '../store/react.ts'
import { catalogKey, completionCacheKey, objectRefKey, selectDescription, selectNamespaces, selectObjects, type CatalogEntry, type CatalogKind, type CompletionSchema } from '../store/catalogStore.ts'
import type { CatalogStore } from '../store/catalogStore.ts'
import { useWorkbench } from './bridge.ts'
import { isSupported, targetKey } from './helpers.ts'

export interface CatalogSlice<T> {
  readonly value: T | undefined
  readonly loading: boolean
  readonly error: UiError | undefined
  /** The target's capabilities allow the feature (false until the snapshot arrived). */
  readonly supported: boolean
}

const EMPTY_SLICE: CatalogSlice<never> = { value: undefined, loading: false, error: undefined, supported: false }

function sliceOf<T>(entry: CatalogEntry | undefined, snapshot: TargetSnapshot | undefined, feature: CoreFeatureId, pick: (entry: CatalogEntry) => T | undefined): CatalogSlice<T> {
  return useMemo(() => (snapshot === undefined ? EMPTY_SLICE as CatalogSlice<T> : {
    value: entry === undefined ? undefined : pick(entry),
    loading: entry?.status === 'loading',
    error: entry?.status === 'error' ? entry.error : undefined,
    supported: isSupported(snapshot.capabilities, feature),
  }), [entry, snapshot, feature, pick])
}

/** Latest target snapshot; (re)read whenever the connection's session generation changes. */
export function useTargetSnapshot(target: TargetRequest | undefined): TargetSnapshot | undefined {
  const { stores } = useWorkbench()
  const catalog = stores.catalog
  const key = target === undefined ? '' : targetKey(target)
  const generation = useStoreSelector(stores.connections.store, (state) => (target === undefined ? undefined : state.sessions[target.connectionId]?.generationId))
  const latest = useRef(target)
  latest.current = target
  useEffect(() => {
    // The Host only resolves a target once its connection has a session; reconnects bump the generation.
    if (key === '' || generation === undefined) return
    // Refresh only when the session generation moved past the cached snapshot (or nothing is cached
    // yet). Re-reading an unchanged snapshot would replace its object identity and re-arm every
    // catalog hook — the "就绪 / 正在读取能力…" status would flicker forever.
    const cached = catalog.snapshotOf(latest.current!)
    void catalog.ensureSnapshot(latest.current!, { refresh: cached !== undefined && cached.generationId !== generation }).catch(() => undefined)
  }, [catalog, key, generation])
  return useStoreSelector(catalog.store, (state) => (key === '' ? undefined : state.snapshots[key]))
}

/** Loads `kind` for `target` once its snapshot is ready; the store dedups, so a re-run is a cache read. */
function useCatalogEntry(target: TargetRequest | undefined, kind: CatalogKind, subKey: string, feature: CoreFeatureId, load: (catalog: CatalogStore, target: TargetRequest) => Promise<unknown>, active = true): { readonly snapshot: TargetSnapshot | undefined; readonly entry: CatalogEntry | undefined } {
  const { stores } = useWorkbench()
  const catalog = stores.catalog
  const snapshot = useTargetSnapshot(target)
  const targetKeyText = target === undefined ? '' : targetKey(target)
  const entryKey = snapshot === undefined ? '' : catalogKey(snapshot, kind, subKey)
  const entry = useStoreSelector(catalog.store, (state) => (entryKey === '' ? undefined : state.entries[entryKey]))
  // A dropped entry (invalidate, epoch change) re-arms the load on the next render.
  const missing = entry === undefined
  const latest = useRef({ target, load })
  latest.current = { target, load }
  useEffect(() => {
    const current = latest.current
    if (!active || current.target === undefined || snapshot === undefined || !isSupported(snapshot.capabilities, feature)) return
    void current.load(catalog, current.target).catch(() => undefined)
  }, [catalog, active, snapshot, targetKeyText, entryKey, feature, missing])
  return { snapshot, entry }
}

const pickNamespaces = (entry: CatalogEntry): readonly string[] | undefined => (entry.status === 'ready' ? selectNamespaces(entry) : undefined)
const pickObjects = (entry: CatalogEntry): CatalogObjects | undefined => selectObjects(entry)
const pickDescription = (entry: CatalogEntry): ObjectDescription | undefined => selectDescription(entry)?.object
const pickCompletion = (entry: CatalogEntry): CompletionSchema | undefined => {
  if (entry.status !== 'ready' || entry.value === undefined || Array.isArray(entry.value)) return undefined
  return 'namespace' in entry.value ? entry.value as CompletionSchema : undefined
}

export function useNamespaces(target: TargetRequest | undefined): CatalogSlice<readonly string[]> {
  const { snapshot, entry } = useCatalogEntry(target, 'namespaces', '', FEATURE_SLICES.catalog.browse, (catalog, current) => catalog.namespaces(current))
  return sliceOf(entry, snapshot, FEATURE_SLICES.catalog.browse, pickNamespaces)
}

export function useObjects(target: TargetRequest | undefined, namespace: string): CatalogSlice<CatalogObjects> {
  const { snapshot, entry } = useCatalogEntry(target, 'objects', namespace, FEATURE_SLICES.catalog.browse, (catalog, current) => catalog.objects(current, namespace), namespace !== '')
  return sliceOf(entry, snapshot, FEATURE_SLICES.catalog.browse, pickObjects)
}

export function useDescription(target: TargetRequest | undefined, ref: ObjectRef | undefined): CatalogSlice<ObjectDescription> {
  const refKey = ref === undefined ? '' : objectRefKey(ref)
  const { snapshot, entry } = useCatalogEntry(target, 'description', refKey, FEATURE_SLICES.catalog.browse, (catalog, current) => catalog.describe(current, ref!), ref !== undefined)
  return sliceOf(entry, snapshot, FEATURE_SLICES.catalog.browse, pickDescription)
}

const COMPLETION_DEBOUNCE_MS = 250

/** Editor completion: one de-duplicated table-name load per target and namespace, debounced like typing. Columns load on demand. */
export function useCompletion(target: TargetRequest | undefined): CatalogSlice<CompletionSchema> {
  const { stores } = useWorkbench()
  const snapshot = useTargetSnapshot(target)
  const key = target === undefined ? '' : targetKey(target)
  const entryKey = snapshot === undefined ? '' : catalogKey(snapshot, 'completion', completionCacheKey(target))
  const entry = useStoreSelector(stores.catalog.store, (state) => (entryKey === '' ? undefined : state.entries[entryKey]))
  const missing = entry === undefined
  const latest = useRef(target)
  latest.current = target
  useEffect(() => {
    if (key === '' || snapshot === undefined || !isSupported(snapshot.capabilities, FEATURE_SLICES.catalog.browse)) return
    const timer = setTimeout(() => { void stores.catalog.completion(latest.current!).catch(() => undefined) }, COMPLETION_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [stores.catalog, key, entryKey, snapshot, missing])
  return sliceOf(entry, snapshot, FEATURE_SLICES.catalog.browse, pickCompletion)
}
