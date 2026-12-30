/**
 * Four current storage domains (control / workspace / history / tasks at version 2). Record
 * versions follow their domain: control 2, workspace 2, history 2, task records 2.
 *
 * There is intentionally no reader for the old `dsh_data_center` domain. Record schemas for
 * connections validate only the product-neutral envelope, so a missing driver never prevents the
 * control domain from opening.
 */
import { defineDomain, domainTable, type DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import type { ZodType } from 'zod'
import { z } from 'zod'
import type {
  ControlStateRecord, HistoryRecord, PersistedTaskRecord, WorkspaceDocument, WorkspacePreferences, WorkspaceStateRecord,
} from '../../shared/types.ts'
import { controlStateSchema, historyRecordSchema, persistedTaskRecordSchema, workspaceStateSchema } from '../../shared/schemas.ts'

function table<V>(schema: z.ZodType<V>): ReturnType<typeof domainTable<string, V>> {
  return domainTable<string, V>(schema as unknown as ZodType<V>)
}

export const controlSpec = defineDomain({
  name: 'dsh_data_center_control', version: 2, layout: 'per-record',
  tables: {
    state: table<ControlStateRecord>(controlStateSchema),
  },
} as unknown as DomainSpec)

export const workspaceSpec = defineDomain({
  name: 'dsh_data_center_workspace', version: 2, layout: 'per-record',
  tables: {
    state: table<WorkspaceStateRecord>(workspaceStateSchema),
  },
} as unknown as DomainSpec)

export const historySpec = defineDomain({
  // Version 2 owns the structured-error HistoryRecord shape. History is disposable presentation
  // data: an old or malformed development record is ignored (and backed up by the backend) instead
  // of making the entire Host fail to open.
  name: 'dsh_data_center_history', version: 2, layout: 'per-record', invalidRecords: 'backup-and-skip',
  tables: { entries: table<HistoryRecord>(historyRecordSchema) },
} as unknown as DomainSpec)

export const taskRecordSchema = persistedTaskRecordSchema
export const tasksSpec = defineDomain({
  // Version 2: a task's terminal error may carry the driver's structured details (constraint, table, hint).
  name: 'dsh_data_center_tasks', version: 2, layout: 'per-record',
  tables: { tasks: table<PersistedTaskRecord>(taskRecordSchema) },
} as unknown as DomainSpec)

export const DATA_CENTER_DOMAIN_NAMES = [
  'dsh_data_center_control', 'dsh_data_center_workspace', 'dsh_data_center_history', 'dsh_data_center_tasks',
] as const

export interface KvTableLike<V> {
  get(key: string): V | undefined
  entries(): IterableIterator<[string, V]>
  keys(): IterableIterator<string>
  readonly size: number
  put(key: string, value: V): Promise<void>
  delete(key: string): Promise<boolean>
  update(key: string, fn: (current: V) => V): Promise<V>
}

export interface DataCenterDomain {
  readonly name: string
  table(name: string): KvTableLike<unknown>
  close(): Promise<void>
}

export interface DataCenterStores {
  readonly control: DataCenterDomain
  readonly workspace: DataCenterDomain
  readonly history: DataCenterDomain
  readonly tasks: DataCenterDomain
  close(): Promise<void>
}

export const defaultWorkspaceDocument: WorkspaceDocument = Object.freeze({
  schemaVersion: 1,
  tabs: Object.freeze([]),
  activeTabId: null,
})

export const defaultWorkspacePreferences: WorkspacePreferences = Object.freeze({
  schemaVersion: 1,
  format: Object.freeze({ keywordCase: 'upper', indent: 2 }),
  results: Object.freeze({ fetchSize: 200, maxRows: 100_000, maxMb: 64, gridStyle: 'grid', zebraStripes: false, fieldAlignment: 'center' }),
  historyEnabled: true,
  language: 'zh',
  layout: Object.freeze({}),
})

export async function openDataCenterDomains(storageDomain: { open(spec: unknown): Promise<unknown> }): Promise<DataCenterStores> {
  const opened: DataCenterDomain[] = []
  const open = async (spec: unknown): Promise<DataCenterDomain> => {
    const domain = await storageDomain.open(spec) as DataCenterDomain
    opened.push(domain)
    return domain
  }
  try {
    const control = await open(controlSpec)
    const workspace = await open(workspaceSpec)
    const history = await open(historySpec)
    const tasks = await open(tasksSpec)
    let closed = false
    return {
      control, workspace, history, tasks,
      async close() {
        if (closed) return
        closed = true
        const failures: unknown[] = []
        for (const domain of [...opened].reverse()) {
          try { await domain.close() } catch (error) { failures.push(error) }
        }
        if (failures.length > 0) throw failures[0]
      },
    }
  } catch (error) {
    for (const domain of [...opened].reverse()) await domain.close().catch(() => undefined)
    throw error
  }
}

/** Small helper for typed table access without leaking unknown table names into application code. */
export function typedTable<V>(domain: DataCenterDomain, name: string): KvTableLike<V> {
  return domain.table(name) as KvTableLike<V>
}

export const EMPTY_WORKSPACE_RECORD_VERSION = z.literal(1)
