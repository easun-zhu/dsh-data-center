/** Structural shape of the pg.Client calls this DriverPack relies on (tests inject a fake). */
import type { PostgresQueryConfig, PostgresQueryTypes } from './client-config.ts'

export type { PostgresQueryConfig, PostgresQueryTypes } from './client-config.ts'

/** One deadline for a cancel: the killer connection's dial and the whole cancel attempt share it. */
export const CANCEL_TIMEOUT_MS = 3000

export interface PostgresField {
  readonly name: string
  readonly dataTypeID: number
}

export interface PostgresQueryResult {
  readonly rows: unknown[][]
  readonly fields: readonly PostgresField[]
  readonly rowCount: number | null
  readonly command?: string | null
}

export interface PostgresClientLike {
  connect(): Promise<void>
  end(): Promise<void>
  query(config: PostgresQueryConfig): Promise<PostgresQueryResult>
  on(event: 'error', listener: (error: unknown) => void): unknown
  getTransactionStatus?(): string | null | undefined
  readonly connection?: { readonly stream?: { destroy(error?: Error): void } }
  readonly processID?: number | null
}

export interface PostgresClientConfig {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password?: string
  readonly database: string
  readonly ssl: false | true | { readonly rejectUnauthorized: boolean }
  readonly application_name: string
  readonly connectionTimeoutMillis?: number
}

export type PostgresClientFactory = (config: PostgresClientConfig) => PostgresClientLike

/** Everything the optional facets need from the session: one extended-protocol round trip. */
export interface QueryRunner {
  query(sql: string, values?: readonly unknown[], signal?: AbortSignal): Promise<PostgresQueryResult>
}
