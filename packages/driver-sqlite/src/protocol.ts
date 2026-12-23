/** IPC wire shapes between the host-side session and the child SQLite runner. */

export type EncodedParam = null | number | bigint | string | Uint8Array

export interface RunnerColumn {
  readonly name: string
  readonly nativeType: string
  readonly table?: string
  readonly column?: string
  readonly database?: string
}

export interface RunnerErrorPayload {
  readonly message: string
  readonly code?: string
  readonly errcode?: number
  readonly errstr?: string
}

export type RunnerRequest =
  | { readonly kind: 'open'; readonly path: string; readonly readOnly: boolean }
  | {
    readonly kind: 'execute'
    readonly sql: string
    readonly params: readonly EncodedParam[]
    readonly maxRows: number
    readonly fetchSize: number
    readonly offset: number
    readonly continuable: boolean
  }
  | { readonly kind: 'query'; readonly sql: string; readonly params: readonly EncodedParam[]; readonly maxRows?: number }
  | { readonly kind: 'fetch'; readonly cursorId: number; readonly maxRows: number; readonly fetchSize: number }
  | { readonly kind: 'cursorClose'; readonly cursorId: number }
  | { readonly kind: 'transaction'; readonly action: 'begin' | 'commit' | 'rollback' }
  | { readonly kind: 'inTransaction' }
  | { readonly kind: 'close' }

interface ReplyBase { readonly id: number }
export interface RunnerOpenReply extends ReplyBase {
  readonly ok: true; readonly kind: 'open'; readonly version: string; readonly inTransaction: boolean
}
export interface RunnerExecuteReply extends ReplyBase {
  readonly ok: true
  readonly kind: 'execute'
  readonly columns: readonly RunnerColumn[]
  readonly rows: readonly (readonly unknown[])[]
  readonly hasMore: boolean
  readonly continuation: boolean
  readonly cursorId?: number
  readonly affectedRows?: number
  readonly insertId?: string
}
export interface RunnerFetchReply extends ReplyBase {
  readonly ok: true
  readonly kind: 'fetch'
  readonly rows: readonly (readonly unknown[])[]
  readonly hasMore: boolean
  readonly affectedRows?: number
  readonly insertId?: string
}
export interface RunnerQueryReply extends ReplyBase {
  readonly ok: true; readonly kind: 'query'; readonly columns: readonly RunnerColumn[]; readonly rows: readonly (readonly unknown[])[]
}
export interface RunnerCursorCloseReply extends ReplyBase { readonly ok: true; readonly kind: 'cursorClose' }
export interface RunnerTransactionReply extends ReplyBase { readonly ok: true; readonly kind: 'transaction'; readonly inTransaction: boolean }
export interface RunnerInTransactionReply extends ReplyBase { readonly ok: true; readonly kind: 'inTransaction'; readonly inTransaction: boolean }
export interface RunnerCloseReply extends ReplyBase { readonly ok: true; readonly kind: 'close' }
export interface RunnerFailureReply extends ReplyBase { readonly ok: false; readonly error: RunnerErrorPayload }

export type RunnerOkReply =
  | RunnerOpenReply | RunnerExecuteReply | RunnerFetchReply | RunnerQueryReply
  | RunnerCursorCloseReply | RunnerTransactionReply | RunnerInTransactionReply | RunnerCloseReply
export type RunnerReply = RunnerOkReply | RunnerFailureReply
export type RunnerMessage = RunnerRequest & { readonly id: number }

/** Rows requested per call: never above maxRows and never above the preferred fetchSize. */
export function batchCount(maxRows: number, fetchSize: number): number {
  const cap = Number.isFinite(maxRows) && maxRows > 0 ? Math.min(Math.floor(maxRows), Number.MAX_SAFE_INTEGER) : 0
  const preferred = Number.isFinite(fetchSize) && fetchSize > 0 ? Math.floor(fetchSize) : cap
  return Math.max(0, Math.min(cap, preferred))
}
