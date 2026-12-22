/**
 * Restored @connection[/namespace] composer source. Candidate identity and reference serialization
 * are local; picks use v2 SessionBinding, addresses come from the manifest `FieldSpec.role` hints,
 * and namespace drill-down reads the v2 catalog through a catalog store (cached per generation).
 */
import type { ConnectionView, DriverCatalogView, SessionBindingRecord } from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { EMPTY_DRIVERS } from '../store/connectionsStore.ts'
import { createCatalogStore, type CatalogStore } from '../store/catalogStore.ts'
import { addressSummary } from './connection-address.ts'
import { manifestFor } from './helpers.ts'

export const MENTION_SOURCE = 'dsh-data-center'

export function mentionText(name: string, database: string | null = null): string {
  const label = /\s/u.test(name) ? `@"${name}` : `@${name}`
  return database === null ? label : `${label}/${database}`
}
export function mentionRef(connectionId: string, database: string | null = null): string { return database === null ? connectionId : `${connectionId}/${database}` }
export function parseMentionRef(ref: string): { readonly connectionId: string; readonly database: string | null } {
  const at = ref.indexOf('/')
  return at === -1 ? { connectionId: ref, database: null } : { connectionId: ref.slice(0, at), database: ref.slice(at + 1) }
}
export function parseMentionQuery(query: string): { readonly name: string; readonly database: string | undefined } {
  const at = query.indexOf('/')
  return at === -1 ? { name: query, database: undefined } : { name: query.slice(0, at), database: query.slice(at + 1) }
}
/** Manifest roles (host/port/service/path/database) with a product-label fallback; never option key names. */
export function mentionAddress(connection: Pick<ConnectionView, 'options' | 'driverId' | 'productId'>, drivers: DriverCatalogView): string {
  return addressSummary(connection.options, manifestFor(drivers, connection.driverId, connection.productId), connection.productId)
}
export function serializeMention(connections: readonly ConnectionView[], ref: string, drivers: DriverCatalogView = EMPTY_DRIVERS): string {
  const { connectionId, database } = parseMentionRef(ref)
  const connection = connections.find((candidate) => candidate.id === connectionId)
  if (connection === undefined) return connectionId
  const configured = connection.options.database
  const scope = database ?? (typeof configured === 'string' && configured !== '' ? configured : null)
  return `${mentionText(connection.name, database)} — database connection "${connection.name}" (${connection.productId} ${mentionAddress(connection, drivers)}${scope === null ? '' : `, database ${scope}`}). Use it through the database tools' \`target\` argument.`
}

export interface MentionCandidate {
  readonly name: string; readonly label?: string; readonly description?: string; readonly hint?: string
  readonly section?: string; readonly value?: string; readonly drill?: boolean
}
export interface MentionCrumb { readonly label: string; readonly value: string; readonly current?: boolean }
export interface MentionSourceDependencies {
  readonly api: Pick<DatabaseApi, 'listConnections' | 'listSessionBindings' | 'listDrivers' | 'bindSession' | 'getTargetSnapshot' | 'listNamespaces' | 'listObjects' | 'describeObject'>
  readonly report?: (message: string) => void
  /** Namespace source; defaults to a private catalog store over `api`. */
  readonly catalog?: Pick<CatalogStore, 'namespaces'>
}
const ROLE_PRIMARY = '主连接'
const ROLE_COMPARISON = '对比连接'
const ROLE_CURRENT = '当前目标'

/** The subset of DSH's InputTriggerSource this source implements; kept local so the bundle needs no runtime import. */
export function createConnectionMentionSource(deps: MentionSourceDependencies) {
  const catalog = deps.catalog ?? createCatalogStore({ api: deps.api })
  let cachedConnections: readonly ConnectionView[] = []
  let drivers: DriverCatalogView = EMPTY_DRIVERS
  const refreshConnections = async (): Promise<readonly ConnectionView[]> => { cachedConnections = await deps.api.listConnections(); return cachedConnections }
  const warmDrivers = async (): Promise<void> => { try { drivers = await deps.api.listDrivers() } catch { /* addresses fall back to the product label */ } }
  const report = (error: unknown): void => { deps.report?.(`database @ source: ${error instanceof Error ? error.message : String(error)}`) }
  const findConnection = (needle: string): ConnectionView | undefined => {
    const cleaned = needle.replace(/^""/u, '').toLowerCase()
    return cachedConnections.find((candidate) => candidate.name.toLowerCase() === cleaned) ?? cachedConnections.find((candidate) => candidate.name.toLowerCase().includes(cleaned))
  }
  const roleOf = (bindings: readonly SessionBindingRecord[], connectionId: string): string | undefined => {
    const binding = bindings.find((candidate) => candidate.connectionId === connectionId)
    return binding === undefined ? undefined : binding.role === 'primary' ? ROLE_PRIMARY : ROLE_COMPARISON
  }
  const addressOf = (connection: ConnectionView): string => mentionAddress(connection, drivers)
  const source = {
    trigger: '@' as const, name: MENTION_SOURCE, order: 5, showGroupTitle: false,
    warm(_session: { readonly sessionId: string }): void { void Promise.all([refreshConnections(), warmDrivers()]).catch(report) },
    async candidates(session: { readonly sessionId: string }, req: { readonly query: string; readonly signal: AbortSignal }): Promise<readonly MentionCandidate[]> {
      const connections = await refreshConnections()
      if (req.signal.aborted) return []
      const bindings = await deps.api.listSessionBindings(session.sessionId).catch(() => [])
      if (req.signal.aborted) return []
      const { name, database } = parseMentionQuery(req.query.trim())
      const needle = name.replace(/^""/u, '').toLowerCase()
      if (database === undefined) {
        return connections.filter((connection) => needle === '' || connection.name.toLowerCase().includes(needle)).map((connection): MentionCandidate => {
          const role = roleOf(bindings, connection.id)
          return { name: connection.name, label: mentionText(connection.name), description: `${connection.productId} · ${addressOf(connection)}`, value: mentionRef(connection.id), drill: true, section: '数据库连接', ...(role === undefined ? {} : { hint: role }) }
        })
      }
      const connection = findConnection(name)
      if (connection === undefined) return []
      let databases: readonly string[]
      try { databases = await catalog.namespaces({ connectionId: connection.id, expectedRevision: connection.revision }) } catch (error) { report(error); return [] }
      if (req.signal.aborted) return []
      const binding = bindings.find((candidate) => candidate.connectionId === connection.id)
      return databases.filter((candidate) => candidate.toLowerCase().includes(database.toLowerCase())).map((candidate): MentionCandidate => ({
        name: candidate, label: mentionText(connection.name, candidate), value: mentionRef(connection.id, candidate),
        section: `数据库 · ${connection.name}`, ...(binding?.namespace[0] === candidate ? { hint: ROLE_CURRENT } : {}),
      }))
    },
    header(_session: { readonly sessionId: string }, req: { readonly query: string; readonly drilled: boolean }): readonly MentionCrumb[] | undefined {
      const parsed = parseMentionQuery(req.query.trim())
      if (parsed.database === undefined || !req.drilled) return undefined
      const connection = findConnection(parsed.name)
      return [{ label: '数据库连接', value: '' }, { label: connection?.name ?? parsed.name, value: '', current: true }]
    },
    onPick(pick: { readonly candidate: MentionCandidate; readonly session: { readonly sessionId: string }; readonly action: 'pick' | 'drill' }): { readonly text?: string; readonly continue?: boolean; readonly insert?: { readonly source: string; readonly ref: string; readonly label: string; readonly clipboardText: string } } | undefined {
      const ref = pick.candidate.value ?? ''
      if (ref === '') return { text: '@', continue: true }
      if (pick.action === 'drill') {
        const connection = cachedConnections.find((candidate) => candidate.id === ref)
        return connection === undefined ? undefined : { text: `${mentionText(connection.name)}/`, continue: true }
      }
      const { connectionId, database } = parseMentionRef(ref)
      const connection = cachedConnections.find((candidate) => candidate.id === connectionId)
      if (connection === undefined) return undefined
      void deps.api.bindSession({ sessionId: pick.session.sessionId, connectionId, ...(database === null ? {} : { namespace: [database] }) }).catch(report)
      return { insert: { source: MENTION_SOURCE, ref, label: mentionText(connection.name, database), clipboardText: mentionText(connection.name, database) } }
    },
    lexicon(_session: { readonly sessionId: string }): readonly string[] { return cachedConnections.map((connection) => connection.name) },
    codec: {
      clipboardText(ref: string): string {
        const { connectionId, database } = parseMentionRef(ref)
        const connection = cachedConnections.find((candidate) => candidate.id === connectionId)
        return connection === undefined ? ref : mentionText(connection.name, database)
      },
      async serialize(ref: string, _signal: AbortSignal): Promise<string> {
        try { await Promise.all([refreshConnections(), warmDrivers()]) } catch { /* use the last warmed snapshot */ }
        return serializeMention(cachedConnections, ref, drivers)
      },
    },
  }
  return source
}
