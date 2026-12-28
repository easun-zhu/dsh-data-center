/**
 * The MySQL product knowledge a JDBC connection reuses (design: docs/JDBC驱动接入设计 §6.7,
 * §8.1): the catalog, planner and session-admin facets, the dialect and edit builders, the lexical
 * profile and the error tables — everything but the `mysql2` transport. The JDBC bundle imports
 * this module and feeds the facet factories its bridge's `query` frame, so a `jdbc:mysql`
 * connection browses, explains and administers sessions exactly like the native pack.
 *
 * Nothing here imports `mysql2`.
 */
export {
  createCatalogFacet, createPlannerFacet, createSessionAdminFacet, foldForeignKeys, foldIndexes, normalizeSignature, numberOf,
  parseRoutineRef, rowIdentityOf, signatureOfParameters, textField, uniqueKeyCandidatesOf,
  type MysqlCatalogOptions, type MysqlQueryRunner, type MysqlSessionAdminOptions, type ObjectRow,
} from './facets.ts'
export {
  buildBatchEditWith, buildEdit, buildEditWith, createDialectRuntime, dialectForSqlMode, dialectRuntime as mysqlDialect, literal,
  quoteIdentifier,
} from './dialect.ts'
export { errorCode, errorDetails, errorErrno, kindForMysqlError } from './errors.ts'
export { IMPLICIT_COMMIT_KEYWORDS, mysqlAuthoring } from './manifest.ts'
export { MYSQL_PROFILES, type MysqlProductProfile } from './profiles.ts'
export { mayChangeSqlMode } from './sql.ts'
