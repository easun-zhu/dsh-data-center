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
export { createCatalogFacet, createSessionsFacet, rowValue, type OracleQueryContext, type OracleQuery, type OracleRow } from './catalog.ts'
export { createPlannerFacet, actualPlanStatement } from './planner.ts'
export { oracleDialect, oracleEditFacet, literal, oracleTimestampLiteral, oracleIntervalSqlLiteral } from './dialect.ts'
export { kindForOracleNumber, oracleErrorDetails, classifyOracleError, fault } from './errors.ts'
export { logicalTypeForNativeType, intervalText } from './values.ts'
export { ORACLE_PROFILES, type OracleProfile, type OracleProductId } from './profile.ts'
export { oracleAuthoring, IMPLICIT_COMMIT_KEYWORDS } from './manifest.ts'
