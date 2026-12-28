/**
 * The Oracle product knowledge a JDBC connection reuses (design: docs/JDBC驱动接入设计 §6.7,
 * §8.1): the catalog and session facets, the planner, the dialect and edit facet, the lexical
 * profile and the error table — everything but the `oracledb` transport. The JDBC bundle imports
 * this module and feeds the facet factories an `OracleQuery` backed by its bridge's `query` frame,
 * so a `jdbc:oracle:thin` connection browses, explains and administers sessions like the native
 * pack (the DDL falls back to the profile's `ddlFallback` when `DBMS_METADATA` is missing).
 *
 * Nothing here imports `oracledb`.
 */
export {
  actualPlanStatement, classifyOracleError, createCatalogFacet, createOracleEditFacet, createPlannerFacet, createSessionsFacet,
  fault, IMPLICIT_COMMIT_KEYWORDS, intervalText, kindForOracleNumber, literal, logicalTypeForNativeType, oracleAuthoring,
  oracleDialect, oracleEditFacet, oracleErrorDetails, oracleIntervalSqlLiteral, oracleTimestampLiteral, ORACLE_PROFILES, rowValue,
  type OracleProductId, type OracleProfile, type OracleQuery, type OracleQueryContext, type OracleRow,
} from '@dsh-data-center/database-kit/oracle'
