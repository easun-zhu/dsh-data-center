/**
 * The narrow node-oracledb 6.10 surface used by this DriverPack (the package ships no typings).
 */
export interface OraMetaData {
  readonly name: string
  /** Column name as stored in the table (the select-list name for expressions). */
  readonly dbColumnName?: string
  readonly dbType?: unknown
  readonly dbTypeName?: string
  readonly nullable?: boolean
  readonly precision?: number
  readonly scale?: number
  /** Declared byte size of VARCHAR2 / CHAR / RAW columns. */
  readonly byteSize?: number
  readonly isJson?: boolean
}

/** A CLOB / NCLOB / BLOB locator (`length` in UCS-2 code points for CLOB / NCLOB, bytes for BLOB). */
export interface OraLob {
  readonly type?: unknown
  readonly length?: number
  /** `offset` is 1-based; `amount` in code points (CLOB / NCLOB) or bytes (BLOB); omitted = everything. */
  getData(offset?: number, amount?: number): Promise<string | Buffer>
  /** node-oracledb 6.10 returns a Promise; older/fake locators may close synchronously. */
  close(): void | Promise<void>
}

export function isOraLob(value: unknown): value is OraLob {
  return typeof value === 'object' && value !== null && typeof (value as { getData?: unknown }).getData === 'function'
}

export interface OraResultSet {
  getRows(numRows: number): Promise<unknown[][]>
  close(): Promise<void>
  readonly metaData?: readonly OraMetaData[]
}

/** `result.warning` of a DDL that succeeded with compilation errors (code `NJS-700`). */
export interface OraWarning {
  readonly code: string
  readonly message?: string
  readonly isRecoverable?: boolean
}

export interface OraResult {
  readonly rows?: unknown[]
  readonly metaData?: readonly OraMetaData[]
  readonly resultSet?: OraResultSet
  readonly rowsAffected?: number
  readonly warning?: OraWarning
}

export interface OraFetchType {
  readonly type: unknown
}

/** Asked per result column; `{ type: STRING | BUFFER }` converts, `undefined` keeps the default representation (a Lob for CLOB / BLOB). */
export type OraFetchTypeHandler = (meta: OraMetaData) => OraFetchType | undefined

export interface OraExecuteOptions {
  readonly outFormat?: number
  readonly maxRows?: number
  readonly fetchArraySize?: number
  readonly resultSet?: boolean
  readonly autoCommit?: boolean
  readonly extendedMetaData?: boolean
  readonly fetchTypeHandler?: OraFetchTypeHandler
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
  readonly STRING: unknown
  readonly BUFFER: unknown
  readonly DB_TYPE_CLOB: unknown
  readonly DB_TYPE_NCLOB: unknown
  readonly DB_TYPE_BLOB: unknown
  readonly DB_TYPE_JSON: unknown
  fetchAsString: unknown[]
  fetchAsBuffer: unknown[]
  getConnection(options: OraGetConnectionOptions): Promise<OraConnection>
}
