/** Static product facts shared by the manifest and the runtime. */
export type OracleProductId = 'oracle' | 'oceanbase-oracle'

export interface OracleProfile {
  readonly id: OracleProductId
  readonly oceanbase: boolean
  readonly plannerEstimated: boolean
  /** Oracle Thin requires a server that node-oracledb 6 supports (12c+). */
  readonly minimumMajor: number | undefined
}

export const ORACLE_PROFILES: Readonly<Record<OracleProductId, OracleProfile>> = Object.freeze({
  'oracle': Object.freeze({ id: 'oracle', oceanbase: false, plannerEstimated: true, minimumMajor: 12 }),
  'oceanbase-oracle': Object.freeze({ id: 'oceanbase-oracle', oceanbase: true, plannerEstimated: false, minimumMajor: undefined }),
})

export function isOracleProductId(value: unknown): value is OracleProductId {
  return value === 'oracle' || value === 'oceanbase-oracle'
}

export function profileOf(value: string): OracleProfile | undefined {
  return isOracleProductId(value) ? ORACLE_PROFILES[value] : undefined
}
