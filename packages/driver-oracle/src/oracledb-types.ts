/** The narrow node-oracledb 6.10 surface used by this DriverPack (the package ships no typings). */
export interface OraMetaData {
  readonly name: string
  readonly dbType?: unknown
  readonly dbTypeName?: string
  readonly nullable?: boolean
  readonly precision?: number
  readonly scale?: number
}

export interface OraResultSet {
  getRows(numRows: number): Promise<unknown[][]>
  close(): Promise<void>
  readonly metaData?: readonly OraMetaData[]
}

export interface OraResult {
  readonly rows?: unknown[]
  readonly metaData?: readonly OraMetaData[]
  readonly resultSet?: OraResultSet
  readonly rowsAffected?: number
}

export interface OraExecuteOptions {
  readonly outFormat?: number
  readonly maxRows?: number
  readonly fetchArraySize?: number
  readonly resultSet?: boolean
  readonly autoCommit?: boolean
  readonly extendedMetaData?: boolean
}

export interface OraConnection {
  execute(sql: string, binds?: readonly unknown[] | Record<string, unknown>, options?: OraExecuteOptions): Promise<OraResult>
  commit(): Promise<void>
  rollback(): Promise<void>
  close(): Promise<void>
  break(): Promise<void>
  readonly transactionInProgress?: boolean
  /** Milliseconds a single round trip may take; node-oracledb breaks the call and throws NJS-123 past it. */
  callTimeout?: number
}

export interface OraGetConnectionOptions {
  readonly user: string
  readonly password?: string
  readonly connectString: string
  readonly connectTimeout?: number
}

export interface OracleModule {
  readonly OUT_FORMAT_ARRAY: number
  readonly OUT_FORMAT_OBJECT: number
  readonly NUMBER: unknown
  readonly CLOB: unknown
  readonly NCLOB: unknown
  readonly BLOB: unknown
  readonly DB_TYPE_TIMESTAMP: unknown
  readonly DB_TYPE_JSON: unknown
  fetchAsString: unknown[]
  fetchAsBuffer: unknown[]
  getConnection(options: OraGetConnectionOptions): Promise<OraConnection>
}
