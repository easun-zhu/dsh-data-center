/**
 * JSON-lines wire shapes between the host-side session / JVM manager and the Java bridge
 * (`bridge/dev/dsh/datacenter/jdbc/Bridge.java`, design §5). Frames travel over the SDK sidecar
 * protocol (`SidecarClient`): `{ id, kind, … }` in, `{ id, ok, true, …body }` or
 * `{ id, ok: false, error }` out. Only JSON lives on the wire: bytes are base64, int64 beyond the
 * safe range is decimal text, nothing is a Buffer or a bigint.
 *
 * The value shapes follow `packages/driver-sqlite/src/protocol.ts` (`EncodedParam`, `RawCell`),
 * plus the tags JDBC needs: `$decimal`, `$temporal`, `$json`, `$opaque`.
 */

/** A parameter as it crosses JSON. */
export type EncodedParam =
  | null
  | number
  | string
  | boolean
  | { readonly $int64: string }
  | { readonly $bytes: string }
  | { readonly $decimal: string }
  | { readonly $json: string }
  /** A text array for `= ANY(?)`: the bridge builds it with `Connection.createArrayOf("text", …)`. */
  | { readonly $array: readonly string[] }
  | { readonly $temporal: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval'; readonly value: string }

/** A typed value on the way back. Result cells, facet values and OUT parameters share this vocabulary. */
export type RawCell =
  | null
  | number
  | string
  | boolean
  | { readonly $int64: string }
  | { readonly $bytes: string; readonly truncated?: true }
  | { readonly $text: string; readonly truncated: true }
  | { readonly $float: 'NaN' | 'Infinity' | '-Infinity' }
  | { readonly $decimal: string; readonly scale: number }
  | { readonly $temporal: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval'; readonly value: string }
  | { readonly $json: string }
  | { readonly $opaque: string; readonly display: string }

export type RawLogicalType = 'bool' | 'integer' | 'number' | 'decimal' | 'text' | 'bytes' | 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval' | 'json' | 'array' | 'unknown'

export interface RawColumn {
  readonly name: string
  readonly label?: string
  readonly nativeType: string
  readonly logicalType: RawLogicalType
  readonly nullable: boolean
  readonly autoIncrement?: true
  readonly precision?: number
  readonly scale?: number
  readonly length?: number
  readonly unsigned?: true
  readonly source?: { readonly namespace?: string; readonly table?: string; readonly column?: string }
}

/** The failure payload of an `ok: false` reply: the bridge reports facts, the TS side classifies. */
export interface BridgeError {
  readonly message: string
  readonly className?: string
  readonly sqlState?: string | null
  readonly vendorCode?: number
  /** The driver reports its connection no longer usable after this statement error (cancel on some drivers). */
  readonly connectionClosed?: boolean
  readonly chain?: readonly { readonly className: string; readonly sqlState?: string | null; readonly vendorCode: number; readonly message: string }[]
}

export interface HelloRequest { readonly kind: 'hello'; readonly driverClass?: string }
export interface AcceptsUrlRequest { readonly kind: 'acceptsUrl'; readonly url: string }
export interface OpenRequest {
  readonly kind: 'open'
  readonly sessionId: string
  readonly url: string
  readonly user?: string
  readonly password?: string
  readonly properties?: Readonly<Record<string, string>>
  readonly readOnly?: boolean
}
export interface SessionRequest { readonly sessionId: string }
export interface CloseRequest extends SessionRequest { readonly kind: 'close' }
export interface PingRequest extends SessionRequest { readonly kind: 'ping'; readonly timeoutMs?: number }
export interface CancelRequest extends SessionRequest { readonly kind: 'cancel'; readonly opId: number }
export interface StatusRequest extends SessionRequest { readonly kind: 'status' }
export interface TransactionRequest extends SessionRequest {
  readonly kind: 'transaction'
  readonly action: 'begin' | 'commit' | 'rollback' | 'savepoint' | 'rollbackTo' | 'release'
  readonly isolation?: 'read-uncommitted' | 'read-committed' | 'repeatable-read' | 'serializable' | 'snapshot'
  readonly readOnly?: boolean
  readonly name?: string
}
export interface ExecuteRequest extends SessionRequest {
  readonly kind: 'execute'
  readonly sql: string
  readonly params: readonly EncodedParam[]
  readonly paramModes?: readonly ('in' | 'out' | 'inout')[]
  readonly call?: boolean
  readonly timeoutMs?: number
  readonly maxRows: number
  readonly fetchSize: number
  readonly continuable: boolean
  /**
   * The bridge may wrap this read in a transaction while its cursor is open so drivers such as
   * pgjdbc fetch by `fetchSize` instead of buffering the whole result set. The caller still sees
   * autocommit semantics; the transaction is committed or rolled back when the cursor ends.
   */
  readonly cursorTransaction?: boolean
  readonly maxCellBytes?: number
  readonly maxBytes?: number
}
export interface FetchRequest extends SessionRequest {
  readonly kind: 'fetch'
  readonly cursorId: number
  readonly maxRows: number
  readonly maxCellBytes?: number
  readonly maxBytes?: number
}
export interface NextRequest extends SessionRequest { readonly kind: 'next'; readonly stmtId: number; readonly maxRows?: number; readonly maxCellBytes?: number; readonly maxBytes?: number }
export interface CursorCloseRequest extends SessionRequest { readonly kind: 'cursorClose'; readonly cursorId: number; readonly cancelFirst?: boolean }
export interface StatementCloseRequest extends SessionRequest { readonly kind: 'statementClose'; readonly stmtId: number }
export interface QueryRequest extends SessionRequest {
  readonly kind: 'query'
  readonly sql: string
  readonly params: readonly EncodedParam[]
  readonly maxRows?: number
  readonly timeoutMs?: number
  readonly maxCellBytes?: number
  /** Run the statement with execute() instead of executeQuery() (a KILL, which has no result set). */
  readonly command?: boolean
}
export type MetadataOp = 'namespaces' | 'objects' | 'describe' | 'indexes' | 'routines'
export interface MetadataRequest extends SessionRequest {
  readonly kind: 'metadata'
  readonly op: MetadataOp
  readonly catalog?: string
  readonly schema?: string
  readonly table?: string
  readonly kinds?: readonly string[]
}
export interface ShutdownRequest { readonly kind: 'shutdown' }

export type BridgeRequest =
  | HelloRequest | AcceptsUrlRequest | OpenRequest | CloseRequest | PingRequest | CancelRequest | StatusRequest | TransactionRequest
  | ExecuteRequest | FetchRequest | NextRequest | CursorCloseRequest | StatementCloseRequest | QueryRequest | MetadataRequest | ShutdownRequest

/* ---- replies (everything but `id` and `ok`) -------------------------------------------------------- */

export interface HelloReply {
  readonly bridgeVersion: string
  readonly javaVersion: string
  readonly driverClass: string
  readonly driverVersion: string
  readonly majorVersion: number
  readonly classes: readonly string[]
  readonly pid: number
}
export interface AcceptsUrlReply { readonly accepts: boolean }
export interface OpenReply {
  readonly sessionId: string
  readonly productName: string
  readonly productVersion: string
  readonly driverName: string
  readonly driverVersion: string
  readonly autoCommit: boolean
  /** JDBC `TransactionIsolation` constant: 1 read-uncommitted, 2 read-committed, 4 repeatable-read, 8 serializable. */
  readonly isolation: number
  readonly readOnly: boolean
}
export interface PingReply { readonly valid: boolean }
export interface CancelReply { readonly cancelled: true; readonly found: boolean; readonly cancelError?: string | null }
export interface TransactionStatusReply {
  readonly autoCommit: boolean
  readonly isolation: number
  readonly readOnly: boolean
  readonly aborted: boolean
  /** Present on `commit`: an aborted PostgreSQL transaction rolled back instead. */
  readonly outcome?: 'commit' | 'rollback'
}
export interface RawWarning { readonly level: 'warning'; readonly sqlState?: string | null; readonly code?: string; readonly message: string }
export interface RawRowsResult { readonly kind: 'rows'; readonly columns: readonly RawColumn[]; readonly rows: readonly (readonly RawCell[])[] }
export interface RawStatusResult { readonly kind: 'status'; readonly affectedRows: number }
export interface ExecuteReply {
  readonly result: RawRowsResult | RawStatusResult | null
  readonly hasMore: boolean
  readonly cursorId?: number
  readonly stmtId?: number
  readonly outParams?: Readonly<Record<string, RawCell>>
  readonly warnings?: readonly RawWarning[]
}
export interface FetchReply { readonly rows: readonly (readonly RawCell[])[]; readonly hasMore: boolean; readonly warnings?: readonly RawWarning[] }
export type NextReply = ExecuteReply
export type CursorCloseReply = Record<string, never>
/** Facet values use the same typed wire encoding as result cells; adapters normalize only at the native-pack boundary. */
export type PlainValue = RawCell
export interface QueryReply { readonly columns: readonly string[]; readonly rows: readonly (readonly PlainValue[])[]; readonly warnings?: readonly RawWarning[] }
export interface MetadataTable { readonly columns: readonly string[]; readonly rows: readonly (readonly PlainValue[])[] }
export type MetadataReply = MetadataTable | ({ readonly catalogs: readonly PlainValue[]; readonly schemas: readonly PlainValue[][] } & MetadataTable) | Record<string, unknown>
export type ShutdownReply = Record<string, never>

/** The bridge protocol version this TS side speaks; `hello` refuses a different one. */
export const BRIDGE_VERSION = '2'
/** Hard maximum of one bridge reply; larger logical results are paged through a cursor. */
export const BRIDGE_MAX_FRAME_BYTES = 32 * 1024 * 1024
/** The entry class of `dc-jdbc-bridge.jar`. */
export const BRIDGE_MAIN_CLASS = 'dev.dsh.datacenter.jdbc.Bridge'
