/**
 * Object lists behind a connection's detail view (库 / 表 / 列 / 索引 / DDL / 会话): lazy, per connection,
 * cached until the connection is disconnected, edited or deleted. Everything comes from the Host; nothing
 * here decides.
 */
import type { DatabaseObject, DbSessionInfo, ErrorInfo, RoutineObject, RoutineRef, RoutineSource, TableDescription, TableObject, TableRef } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { toErrorInfo } from './connections.ts'
import { createStore, type Store } from './snapshot.ts'

export interface ConnectionBrowse {
  readonly databases: readonly DatabaseObject[] | null
  readonly databasesError: ErrorInfo | null
  readonly loadingDatabases: boolean
  /** Loaded tables per database name. */
  readonly tables: Readonly<Record<string, readonly TableObject[]>>
  readonly tablesErrors: Readonly<Record<string, ErrorInfo>>
  readonly loadingTables: Readonly<Record<string, boolean>>
  readonly sessions: readonly DbSessionInfo[] | null
  readonly sessionsError: ErrorInfo | null
  readonly loadingSessions: boolean
  /** Table details and DDL per table key (see `tableKey`), loaded on demand when a table is opened. */
  readonly descriptions: Readonly<Record<string, TableDescription>>
  readonly descriptionErrors: Readonly<Record<string, ErrorInfo>>
  readonly loadingDescriptions: Readonly<Record<string, boolean>>
  readonly ddls: Readonly<Record<string, string>>
  readonly ddlErrors: Readonly<Record<string, ErrorInfo>>
  readonly loadingDdl: Readonly<Record<string, boolean>>
  /** Stored procedures and functions per database, and their source per routine key (see `routineKey`), M3. */
  readonly routines: Readonly<Record<string, readonly RoutineObject[]>>
  readonly routinesErrors: Readonly<Record<string, ErrorInfo>>
  readonly loadingRoutines: Readonly<Record<string, boolean>>
  readonly routineSources: Readonly<Record<string, RoutineSource>>
  readonly routineSourceErrors: Readonly<Record<string, ErrorInfo>>
  readonly loadingRoutineSource: Readonly<Record<string, boolean>>
}

export type BrowseState = Readonly<Record<string, ConnectionBrowse>>

/** Cache key of one table; NUL cannot occur in identifiers and keeps `a.b`+`c` apart from `a`+`b.c`. */
export function tableKey(ref: TableRef): string {
  return `${ref.database}\u0000${ref.schema ?? ''}\u0000${ref.table}`
}

/** Cache key of one routine; the kind keeps a procedure and a function of one name apart (PostgreSQL allows both). */
export function routineKey(ref: RoutineRef): string {
  return `${ref.database}\u0000${ref.schema ?? ''}\u0000${ref.name}\u0000${ref.kind}`
}

/** `database → table → columns` in the shape lang-sql completes from; a table shows as soon as it was listed, columns once it was opened. */
export type SqlNamespace = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>

export function sqlNamespaceOf(entry: ConnectionBrowse | undefined): SqlNamespace {
  const out: Record<string, Record<string, readonly string[]>> = {}
  if (entry === undefined) return out
  for (const [database, tables] of Object.entries(entry.tables)) {
    const names: Record<string, readonly string[]> = {}
    for (const table of tables) {
      const label = table.schema === undefined ? table.name : `${table.schema}.${table.name}`
      names[label] = entry.descriptions[tableKey({ database, schema: table.schema, table: table.name })]?.columns.map((column) => column.name) ?? []
    }
    out[database] = names
  }
  return out
}

export interface BrowseStore extends Store<BrowseState> {
  loadDatabases(id: string): Promise<void>
  /** Loads the database list once per connection (the SQL tabs' and the AI panel's 库 pickers, M3 round 1). */
  ensureDatabases(id: string): Promise<void>
  loadTables(id: string, database: string): Promise<void>
  loadDescription(id: string, ref: TableRef): Promise<void>
  loadDdl(id: string, ref: TableRef): Promise<void>
  loadSessions(id: string): Promise<void>
  /** Ends another server session and reloads the list (M3); the error, if any, lands in `sessionsError`. */
  killSession(id: string, sessionId: number): Promise<void>
  loadRoutines(id: string, database: string): Promise<void>
  loadRoutineSource(id: string, ref: RoutineRef): Promise<void>
  /** Drops everything cached for a connection (disconnected, edited or deleted). */
  forget(id: string): void
}

export const EMPTY_BROWSE: ConnectionBrowse = Object.freeze({
  databases: null, databasesError: null, loadingDatabases: false,
  tables: {}, tablesErrors: {}, loadingTables: {},
  sessions: null, sessionsError: null, loadingSessions: false,
  descriptions: {}, descriptionErrors: {}, loadingDescriptions: {},
  ddls: {}, ddlErrors: {}, loadingDdl: {},
  routines: {}, routinesErrors: {}, loadingRoutines: {},
  routineSources: {}, routineSourceErrors: {}, loadingRoutineSource: {},
})

function without<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  const { [key]: _dropped, ...rest } = record
  return rest
}

export function createBrowseStore(api: DatabaseApi): BrowseStore {
  const store = createStore<BrowseState>({})
  const patch = (id: string, fn: (entry: ConnectionBrowse) => ConnectionBrowse): void => {
    store.update((s) => ({ ...s, [id]: fn(s[id] ?? EMPTY_BROWSE) }))
  }
  return {
    ...store,
    async loadDatabases(id) {
      patch(id, (e) => ({ ...e, loadingDatabases: true, databasesError: null }))
      try {
        const databases = await unwrap(api.listDatabases(id))
        patch(id, (e) => ({ ...e, loadingDatabases: false, databases }))
      } catch (error) {
        patch(id, (e) => ({ ...e, loadingDatabases: false, databasesError: toErrorInfo(error) }))
      }
    },
    async ensureDatabases(id) {
      const entry = store.getSnapshot()[id]
      if (entry !== undefined && (entry.databases !== null || entry.loadingDatabases)) return
      await this.loadDatabases(id)
    },
    async loadTables(id, database) {
      patch(id, (e) => ({ ...e, loadingTables: { ...e.loadingTables, [database]: true }, tablesErrors: without(e.tablesErrors, database) }))
      try {
        const tables = await unwrap(api.listTables(id, database))
        patch(id, (e) => ({ ...e, loadingTables: { ...e.loadingTables, [database]: false }, tables: { ...e.tables, [database]: tables } }))
      } catch (error) {
        patch(id, (e) => ({ ...e, loadingTables: { ...e.loadingTables, [database]: false }, tablesErrors: { ...e.tablesErrors, [database]: toErrorInfo(error) } }))
      }
    },
    async loadSessions(id) {
      patch(id, (e) => ({ ...e, loadingSessions: true, sessionsError: null }))
      try {
        const sessions = await unwrap(api.listDbSessions(id))
        patch(id, (e) => ({ ...e, loadingSessions: false, sessions }))
      } catch (error) {
        patch(id, (e) => ({ ...e, loadingSessions: false, sessionsError: toErrorInfo(error) }))
      }
    },
    async loadDescription(id, ref) {
      const key = tableKey(ref)
      patch(id, (e) => ({ ...e, loadingDescriptions: { ...e.loadingDescriptions, [key]: true }, descriptionErrors: without(e.descriptionErrors, key) }))
      try {
        const description = await unwrap(api.describeTable(id, ref))
        patch(id, (e) => ({ ...e, loadingDescriptions: { ...e.loadingDescriptions, [key]: false }, descriptions: { ...e.descriptions, [key]: description } }))
      } catch (error) {
        patch(id, (e) => ({ ...e, loadingDescriptions: { ...e.loadingDescriptions, [key]: false }, descriptionErrors: { ...e.descriptionErrors, [key]: toErrorInfo(error) } }))
      }
    },
    async loadDdl(id, ref) {
      const key = tableKey(ref)
      patch(id, (e) => ({ ...e, loadingDdl: { ...e.loadingDdl, [key]: true }, ddlErrors: without(e.ddlErrors, key) }))
      try {
        const ddl = await unwrap(api.getDdl(id, ref))
        patch(id, (e) => ({ ...e, loadingDdl: { ...e.loadingDdl, [key]: false }, ddls: { ...e.ddls, [key]: ddl } }))
      } catch (error) {
        patch(id, (e) => ({ ...e, loadingDdl: { ...e.loadingDdl, [key]: false }, ddlErrors: { ...e.ddlErrors, [key]: toErrorInfo(error) } }))
      }
    },
    async killSession(id, sessionId) {
      patch(id, (e) => ({ ...e, sessionsError: null }))
      try {
        await unwrap(api.killDbSession(id, sessionId))
        await this.loadSessions(id)
      } catch (error) {
        patch(id, (e) => ({ ...e, sessionsError: toErrorInfo(error) }))
      }
    },
    async loadRoutines(id, database) {
      patch(id, (e) => ({ ...e, loadingRoutines: { ...e.loadingRoutines, [database]: true }, routinesErrors: without(e.routinesErrors, database) }))
      try {
        const routines = await unwrap(api.listProcedures(id, database))
        patch(id, (e) => ({ ...e, loadingRoutines: { ...e.loadingRoutines, [database]: false }, routines: { ...e.routines, [database]: routines } }))
      } catch (error) {
        patch(id, (e) => ({ ...e, loadingRoutines: { ...e.loadingRoutines, [database]: false }, routinesErrors: { ...e.routinesErrors, [database]: toErrorInfo(error) } }))
      }
    },
    async loadRoutineSource(id, ref) {
      const key = routineKey(ref)
      patch(id, (e) => ({ ...e, loadingRoutineSource: { ...e.loadingRoutineSource, [key]: true }, routineSourceErrors: without(e.routineSourceErrors, key) }))
      try {
        const source = await unwrap(api.getRoutineSource(id, ref))
        patch(id, (e) => ({ ...e, loadingRoutineSource: { ...e.loadingRoutineSource, [key]: false }, routineSources: { ...e.routineSources, [key]: source } }))
      } catch (error) {
        patch(id, (e) => ({ ...e, loadingRoutineSource: { ...e.loadingRoutineSource, [key]: false }, routineSourceErrors: { ...e.routineSourceErrors, [key]: toErrorInfo(error) } }))
      }
    },
    forget(id) {
      store.update((s) => {
        if (!(id in s)) return s
        const { [id]: _dropped, ...rest } = s
        return rest
      })
    },
  }
}
