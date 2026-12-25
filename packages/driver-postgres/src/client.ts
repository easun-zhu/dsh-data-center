/** Structural shape of the pg.Client calls this DriverPack relies on (tests inject a fake). */
import type { PostgresQueryConfig } from './client-config.ts'

export type { PostgresQueryConfig, PostgresQueryTypes } from './client-config.ts'

/** One deadline for a cancel: the killer connection's dial and the whole cancel attempt share it. */
export const CANCEL_TIMEOUT_MS = 3000

/**
 * One deadline for closing a result portal (Close + Sync). The close runs on the caller's path
 * (next statement, transaction control, continuation close) and must never hang there: a portal
 * that stays open across pages has `statement_timeout` lifted, so no server bound protects it.
 */
export const CURSOR_CLOSE_TIMEOUT_MS = 2000

/** A PostgreSQL protocol notice (NOTICE / WARNING / INFO / LOG / DEBUG) as pg hands it over. */
export interface PostgresNotice {
  readonly severity?: string
  readonly code?: string
  readonly message?: string
  readonly hint?: string
}

/** `CommandComplete` as pg-protocol parses it: `text` is the server's verbatim command tag. */
export interface PostgresCommandComplete {
  readonly text?: string
}

export interface PostgresField {
  readonly name: string
  readonly dataTypeID: number
  /** OID of the table the column comes from; 0 for expressions. */
  readonly tableID?: number
  /** `attnum` of the column in `tableID`; 0 for expressions. */
  readonly columnID?: number
  /** The type modifier (-1 = none): numeric(p,s), varchar(n), timestamp(p), bit(n). */
  readonly dataTypeModifier?: number
}

export interface PostgresQueryResult {
  readonly rows: unknown[][]
  readonly fields: readonly PostgresField[]
  readonly rowCount: number | null
  /** pg keeps only the first word of the command tag (`INSERT`); the verbatim tag comes from `connection.on('commandComplete')`. */
  readonly command?: string | null
}

/** The TLS material of a connection as pg takes it: PEM text, not file paths. */
export interface PostgresSslOptions {
  readonly rejectUnauthorized: boolean
  readonly ca?: string
  readonly cert?: string
  readonly key?: string
}

export interface PostgresClientLike {
  connect(): Promise<void>
  end(): Promise<void>
  query(config: PostgresQueryConfig): Promise<PostgresQueryResult>
  on(event: 'error', listener: (error: unknown) => void): unknown
  on(event: 'notice', listener: (notice: PostgresNotice) => void): unknown
  getTransactionStatus?(): string | null | undefined
  readonly connection?: {
    readonly stream?: { destroy(error?: Error): void }
    /** Protocol-level listener of pg's Connection (`commandComplete` carries the verbatim tag). */
    on?(event: 'commandComplete', listener: (message: PostgresCommandComplete) => void): unknown
  }
  readonly processID?: number | null
}

/** One server-side portal: the statement is parsed and bound once, then fetched in batches. */
export interface PostgresCursorLike {
  /** Column metadata from the portal's RowDescription; valid after the first read resolves. */
  readonly fields: readonly PostgresField[]
  /** The server's verbatim command tag once the portal completed (`SELECT 3`, `INSERT 0 3`); undefined while suspended. */
  readonly command?: string
  /** True once the statement completed (CommandComplete received) and the connection is idle again. */
  readonly done?: boolean
  read(rows: number): Promise<unknown[][]>
  /** Idempotent; an exhausted cursor closes immediately. */
  close(): Promise<void>
}

/** Test seam: replaces pg-cursor without touching the session state machine. */
export type PostgresCursorFactory = (
  client: PostgresClientLike, text: string, values: readonly unknown[],
) => PostgresCursorLike

export interface PostgresClientConfig {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password?: string
  readonly database: string
  readonly ssl: false | PostgresSslOptions
  readonly application_name: string
  readonly connectionTimeoutMillis?: number
}

export type PostgresClientFactory = (config: PostgresClientConfig) => PostgresClientLike

/** Everything the optional facets need from the session: one extended-protocol round trip. */
export interface QueryRunner {
  query(sql: string, values?: readonly unknown[], signal?: AbortSignal): Promise<PostgresQueryResult>
}
