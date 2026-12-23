/**
 * The tiny slice of `pg` this DriverPack uses. `pg` ships no declarations of its own and the
 * workspace deliberately does not add @types/pg; keeping the surface explicit also makes the
 * mocked-client tests honest about which calls the driver is allowed to make.
 */
declare module 'pg' {
  export interface ClientConfig {
    host?: string
    port?: number
    user?: string
    password?: string
    database?: string
    ssl?: boolean | { rejectUnauthorized?: boolean }
    application_name?: string
    connectionTimeoutMillis?: number
  }

  export interface FieldInfo {
    name: string
    dataTypeID: number
  }

  export interface QueryResultLike {
    rows: unknown[][]
    rowCount: number | null
    fields: FieldInfo[]
    command?: string | null
  }

  export interface QueryConfig {
    text: string
    values?: unknown[]
    rowMode?: 'array'
    queryMode?: 'extended'
    types?: { getTypeParser(oid: number, format?: string): (value: string) => unknown }
  }

  export class Client {
    constructor(config?: ClientConfig)
    connect(): Promise<void>
    end(): Promise<void>
    query(config: QueryConfig): Promise<QueryResultLike>
    on(event: 'error', listener: (error: unknown) => void): this
    getTransactionStatus?(): string | null | undefined
    connection?: { stream?: { destroy(error?: Error): void } }
  }

  export const types: {
    getTypeParser(oid: number, format?: string): (value: string) => unknown
  }
}

declare module 'pg-cursor' {
  export interface CursorConfig {
    rowMode?: 'array'
    types?: { getTypeParser(oid: number, format?: string): (value: string) => unknown }
  }

  /** The subset of pg-cursor@2 this DriverPack uses; the portal is submitted via client.query(cursor). */
  export default class Cursor {
    constructor(text: string, values?: unknown[], config?: CursorConfig)
    read(rows: number): Promise<unknown[][]>
    close(): Promise<void>
  }
}
