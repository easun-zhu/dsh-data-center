/**
 * Shared transport helpers for every facet (generic and native-pack adapters): the bridge's
 * one-shot `query` and `metadata` frames, with plain JSON values in and out.
 */
import type { SidecarClient } from '@dsh-data-center/driver-sdk/runtime'
import type { EncodedParam, MetadataOp, MetadataReply, PlainValue, QueryReply, RawWarning } from './protocol.ts'
import type { Diagnostic } from '@dsh-data-center/driver-sdk/wire'
import type { JsonObject } from '@dsh-data-center/driver-sdk/wire'

export const METADATA_TIMEOUT_MS = 60_000

export interface MetadataQuery { readonly op: MetadataOp; readonly schema?: string; readonly table?: string; readonly kinds?: readonly string[] }

/** One `DatabaseMetaData` op on the session's connection. */
export async function metadata(client: SidecarClient, sessionId: string, request: MetadataQuery, signal?: AbortSignal): Promise<MetadataReply> {
  const reply = await client.request({ kind: 'metadata', sessionId, ...request } as unknown as JsonObject, {
    signal, timeoutMs: METADATA_TIMEOUT_MS,
    onAbort: (requestId) => { void client.request({ kind: 'cancel', sessionId, opId: requestId }, { timeoutMs: 2_000 }).catch(() => undefined) },
  })
  return reply as unknown as MetadataReply
}

/** A table-shaped view of a metadata reply (`{ columns, rows }` at the top level or under `key`). */
export function tableOf(reply: MetadataReply, key?: string): { readonly columns: readonly string[]; readonly rows: readonly (readonly PlainValue[])[] } {
  const source = key === undefined ? reply : (reply as Record<string, unknown>)[key]
  if (typeof source !== 'object' || source === null || !('rows' in source)) return { columns: [], rows: [] }
  return source as { readonly columns: readonly string[]; readonly rows: readonly (readonly PlainValue[])[] }
}

/** One read-only query for catalog / planner / session SQL: reads up to maxRows and closes. */
export async function query(client: SidecarClient, sessionId: string, sql: string, params: readonly EncodedParam[], options: { readonly maxRows?: number; readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly command?: boolean }): Promise<QueryReply> {
  const reply = await client.request({
    kind: 'query', sessionId, sql, params, ...(options.maxRows === undefined ? {} : { maxRows: options.maxRows }), ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.command === true ? { command: true } : {}),
  } as unknown as JsonObject, {
    signal: options.signal, timeoutMs: (options.timeoutMs ?? METADATA_TIMEOUT_MS) + 5_000,
    onAbort: (requestId) => { void client.request({ kind: 'cancel', sessionId, opId: requestId }, { timeoutMs: 2_000 }).catch(() => undefined) },
  })
  return reply as unknown as QueryReply
}

export function warningsOf(warnings: readonly RawWarning[] | undefined): Diagnostic[] {
  return (warnings ?? []).map((warning) => ({ level: warning.level, ...(warning.sqlState ? { sqlState: warning.sqlState } : {}), ...(warning.code ? { code: warning.code } : {}), message: warning.message }))
}
