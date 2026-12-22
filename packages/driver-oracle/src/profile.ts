/**
 * Static product facts shared by the manifest and the runtime: one row per product, no `if (product)`
 * branches anywhere else. Runtime code reads the table; the manifest reads the same objects.
 */
export type OracleProductId = 'oracle' | 'oceanbase-oracle'

export interface OracleProfile {
  readonly id: OracleProductId
  /** Label reported as the server version when no probe yields a number. */
  readonly label: string
  /** Oracle Thin requires a server that node-oracledb 6 supports (12c+); undefined = no gate. */
  readonly minimumMajor: number | undefined
  readonly plannerEstimated: boolean
  /** Session NLS statements run in order at connect so DATE/TIMESTAMP arrive as ISO-like text. */
  readonly nlsSetup: readonly string[]
  /** Whether a failing NLS statement is tolerated (a product that rejects the combined form). */
  readonly nlsSetupTolerant: boolean
  /** Ordered version probes; the first non-empty answer wins. */
  readonly versionProbes: readonly string[]
  /** Patterns that pull a version out of a banner line, tried in order after the dotted form. */
  readonly versionPatterns: readonly RegExp[]
  /** `SET TRANSACTION` is not parsed: the managed begin falls back to a no-op round trip. */
  readonly beginFallback: boolean
  /** `DBMS_METADATA` is missing: DDL falls back to `SHOW CREATE`. */
  readonly ddlFallback: boolean
  /** How maintained schemas are excluded without a namespace: `server` asks ORACLE_MAINTAINED, `static` uses the known list. */
  readonly maintainedSchemas: 'server' | 'static'
}

export const ORACLE_PROFILES: Readonly<Record<OracleProductId, OracleProfile>> = Object.freeze({
  'oracle': Object.freeze({
    id: 'oracle',
    label: 'Oracle',
    minimumMajor: 12,
    plannerEstimated: true,
    nlsSetup: Object.freeze([
      "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'",
    ]),
    nlsSetupTolerant: false,
    versionProbes: Object.freeze([
      "SELECT version AS v FROM product_component_version WHERE product LIKE '%Database%' ORDER BY version DESC",
      'SELECT version AS v FROM product_component_version ORDER BY version DESC',
      "SELECT banner AS v FROM v$version WHERE banner LIKE 'Oracle%' AND ROWNUM = 1",
    ]),
    versionPatterns: Object.freeze([/Release\s+(\d+(?:\.\d+)+)/i, /(\d+)c\b/i]),
    beginFallback: false,
    ddlFallback: false,
    maintainedSchemas: 'server',
  }),
  'oceanbase-oracle': Object.freeze({
    id: 'oceanbase-oracle',
    label: 'OceanBase (Oracle mode)',
    minimumMajor: undefined,
    plannerEstimated: false,
    nlsSetup: Object.freeze([
      "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'",
      "ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'",
      "ALTER SESSION SET NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'",
    ]),
    nlsSetupTolerant: true,
    versionProbes: Object.freeze([
      'SELECT ob_version() AS v FROM dual',
      'SELECT version AS v FROM product_component_version ORDER BY version DESC',
      'SELECT banner AS v FROM v$version WHERE ROWNUM = 1',
    ]),
    versionPatterns: Object.freeze([]),
    beginFallback: true,
    ddlFallback: true,
    maintainedSchemas: 'static',
  }),
})

export function isOracleProductId(value: unknown): value is OracleProductId {
  return value === 'oracle' || value === 'oceanbase-oracle'
}

export function profileOf(value: string): OracleProfile | undefined {
  return isOracleProductId(value) ? ORACLE_PROFILES[value] : undefined
}
