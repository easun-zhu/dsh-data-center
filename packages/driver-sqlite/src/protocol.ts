/**
 * JSON-lines wire shapes between the host-side session and the child SQLite runner.
 *
 * The frames travel over the SDK sidecar protocol (`serveSidecar` / `SidecarClient`):
 *   request  `{ id, kind: 'execute', ... }`   one line of JSON on the runner's stdin
 *   reply    `{ id, ok: true, ...body }`      one line of JSON on the runner's stdout
 *            `{ id, ok: false, error: { message, code?, errcode?, errstr? } }`
 * `id` is assigned by the client; the body is everything but `id` / `ok`.
 *
 * Only JSON lives on the wire: bound bytes travel as base64, integers stay JS numbers or
 * decimal strings (int64 is exact through JSON), nothing is a Buffer or a bigint.
 */

/**
 * A parameter as it crosses JSON. `int64` keeps its exact decimal text, bytes travel as base64.
 * A boolean is accepted on the wire and bound as `1 / 0` (node:sqlite refuses boolean binds).
 */
export type EncodedParam =
  | null
  | number
  | string
  | boolean
  | { readonly $int64: string }
  | { readonly $bytes: string }

/**
 * A raw cell on the way back, before the host decodes it into a CellValue. Text travels as itself
 * (wrapped only when truncated), int64 as decimal text, bytes as base64, IEEE specials by name.
 */
export type RawCell =
  | null
  | number
  | string
  | boolean
  | { readonly $int64: string }
  | { readonly $bytes: string; readonly truncated?: true }
  | { readonly $text: string; readonly truncated: true }
  | { readonly $float: 'NaN' | 'Infinity' | '-Infinity' }
  | { readonly $opaque: string }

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

/** A positive integer or absent; the runner treats anything else as "no limit". */
export type Limit = number | undefined

/** `PRAGMA busy_timeout` in milliseconds when the connection options name none. */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000

export interface OpenRequest {
  readonly kind: 'open'
  readonly path: string
  readonly readOnly: boolean
  /** `PRAGMA busy_timeout` in milliseconds after open; absent keeps `DEFAULT_BUSY_TIMEOUT_MS`. */
  readonly busyTimeoutMs?: number
}

export interface ExecuteRequestFrame {
  readonly kind: 'execute'
  readonly sql: string
  readonly params: readonly EncodedParam[]
  readonly maxRows: number
  readonly fetchSize: number
  readonly offset: number
  readonly continuable: boolean
  /** Per-cell byte limit for text / blob values; absent or non-positive means no truncation. */
  readonly maxCellBytes?: number
  /** Row-byte budget of this batch (a row's JSON wire size, UTF-8); absent or non-positive means unlimited. */
  readonly maxBytes?: number
}

export interface QueryRequestFrame {
  readonly kind: 'query'
  readonly sql: string
  readonly params: readonly EncodedParam[]
  readonly maxRows?: number
  readonly maxCellBytes?: number
}

export interface FetchRequestFrame {
  readonly kind: 'fetch'
  readonly cursorId: number
  readonly maxRows: number
  readonly fetchSize: number
  readonly maxCellBytes?: number
  readonly maxBytes?: number
}

export interface CursorCloseRequestFrame { readonly kind: 'cursorClose'; readonly cursorId: number }
export interface TransactionRequestFrame {
  readonly kind: 'transaction'
  readonly action: 'begin' | 'commit' | 'rollback' | 'savepoint' | 'rollbackTo' | 'release'
  /** `BEGIN IMMEDIATE` takes the write lock at once; plain `BEGIN` defers it. */
  readonly immediate?: boolean
  /** Savepoint name for `savepoint` / `rollbackTo` / `release`; validated and quoted by the runner. */
  readonly name?: string
}
export interface InTransactionRequestFrame { readonly kind: 'inTransaction' }
export interface CloseRequestFrame { readonly kind: 'close' }

export type RunnerRequest =
  | OpenRequest | ExecuteRequestFrame | QueryRequestFrame | FetchRequestFrame | CursorCloseRequestFrame
  | TransactionRequestFrame | InTransactionRequestFrame | CloseRequestFrame

/** A request with its sidecar id, as the runner receives it. */
export type RunnerMessage = RunnerRequest & { readonly id: number }

export interface RunnerOpenReply {
  readonly kind: 'open'; readonly version: string; readonly inTransaction: boolean
}
export interface RunnerExecuteReply {
  readonly kind: 'execute'
  readonly columns: readonly RunnerColumn[]
  readonly rows: readonly (readonly RawCell[])[]
  readonly hasMore: boolean
  readonly continuation: boolean
  readonly cursorId?: number
  /** Direct changes (triggers excluded), both for status results and for DML … RETURNING rows. */
  readonly affectedRows?: number
  readonly insertId?: string
}
export interface RunnerFetchReply {
  readonly kind: 'fetch'
  readonly rows: readonly (readonly RawCell[])[]
  readonly hasMore: boolean
}
export interface RunnerQueryReply {
  readonly kind: 'query'; readonly columns: readonly RunnerColumn[]; readonly rows: readonly (readonly RawCell[])[]
}
export interface RunnerCursorCloseReply { readonly kind: 'cursorClose' }
export type RunnerTransactionOutcome = 'commit' | 'rollback' | 'error-rollback'
export interface RunnerTransactionReply {
  readonly kind: 'transaction'; readonly inTransaction: boolean
  readonly outcome?: RunnerTransactionOutcome
}
export interface RunnerInTransactionReply {
  readonly kind: 'inTransaction'; readonly inTransaction: boolean
  /** True together with `inTransaction:false` after a statement rolled back the whole transaction. */
  readonly aborted?: boolean
  readonly outcome?: RunnerTransactionOutcome
}
export interface RunnerCloseReply { readonly kind: 'close' }

export type RunnerOkReply =
  | RunnerOpenReply | RunnerExecuteReply | RunnerFetchReply | RunnerQueryReply
  | RunnerCursorCloseReply | RunnerTransactionReply | RunnerInTransactionReply | RunnerCloseReply

/** Reply bodies are plain JSON objects; the host narrows them by `kind`. */
export type RunnerReply = RunnerOkReply

/** Rows requested per call: never above maxRows and never above the preferred fetchSize. */
export function batchCount(maxRows: number, fetchSize: number): number {
  const cap = Number.isFinite(maxRows) && maxRows > 0 ? Math.min(Math.floor(maxRows), Number.MAX_SAFE_INTEGER) : 0
  const preferred = Number.isFinite(fetchSize) && fetchSize > 0 ? Math.floor(fetchSize) : cap
  return Math.max(0, Math.min(cap, preferred))
}

/** A positive finite integer or `undefined`. */
export function positiveLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

/** `PRAGMA busy_timeout` in milliseconds: a non-negative finite integer, or `undefined` when the value is unusable. */
export function busyTimeoutOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.floor(value), 86_400_000) : undefined
}
