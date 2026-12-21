/** Query configuration shared by the structural client types (kept separate to avoid type cycles). */
export interface PostgresQueryTypes {
  getTypeParser(oid: number, format?: string): (value: string) => unknown
}

export interface PostgresQueryConfig {
  readonly text: string
  readonly values: readonly unknown[]
  readonly rowMode: 'array'
  readonly queryMode: 'extended'
  readonly types?: PostgresQueryTypes
}
