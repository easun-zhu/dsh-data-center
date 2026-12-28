/** Stable public re-export of the shared MySQL compatibility kernel. */
export {
  buildBatchEditWith, buildEdit, buildEditWith, createCatalogFacet, createDialectRuntime, createPlannerFacet, createSessionAdminFacet,
  dialectForSqlMode, dialectRuntime as mysqlDialect, errorCode, errorDetails, errorErrno, foldForeignKeys, foldIndexes,
  IMPLICIT_COMMIT_KEYWORDS, kindForMysqlError, literal, mayChangeSqlMode, mysqlAuthoring, normalizeSignature, numberOf,
  parseRoutineRef, quoteIdentifier, rowIdentityOf, signatureOfParameters, textField, uniqueKeyCandidatesOf,
  type MysqlCatalogOptions, type MysqlProductProfile, type MysqlQueryRunner, type MysqlSessionAdminOptions, type ObjectRow,
} from '@dsh-data-center/database-kit/mysql-knowledge'
export { MYSQL_PROFILES } from './profiles.ts'
