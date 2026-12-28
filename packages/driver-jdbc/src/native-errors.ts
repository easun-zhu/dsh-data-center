/**
 * Native-pack error tables for bridge replies: PostgreSQL's SQLSTATE table, Oracle's ORA code
 * table and MySQL's errno/SQLSTATE table refine the generic JDBC classification. Kept in its own
 * module so `errors.ts` and the facet adapters can both use it without an import cycle.
 */
import type { DriverErrorDetails, DriverErrorKind } from '@dsh-data-center/driver-sdk/wire'
import { kindForSqlState as pgKindForSqlState, pgErrorDetails } from '@dsh-data-center/driver-postgres/knowledge'
import { kindForOracleNumber, oracleErrorDetails } from '@dsh-data-center/database-kit/oracle'
import { errorDetails as mysqlErrorDetails, kindForMysqlError } from '@dsh-data-center/database-kit/mysql-knowledge'

export interface NativeReplyFacts {
  readonly sqlState?: string | null
  readonly vendorCode?: number
  readonly message: string
}

export function nativeErrorRefinement(presetId: string, reply: NativeReplyFacts): { readonly kind?: DriverErrorKind; readonly details?: DriverErrorDetails } {
  const position = /at character (\d+)/i.exec(reply.message)
  if (presetId === 'postgresql' && typeof reply.sqlState === 'string') {
    return {
      kind: pgKindForSqlState(reply.sqlState, reply.message),
      details: pgErrorDetails({ code: reply.sqlState, message: reply.message, ...(position === null ? {} : { position: Number(position[1]) }) }) ?? undefined,
    }
  }
  if ((presetId === 'oracle' || presetId === 'oceanbase-oracle') && typeof reply.vendorCode === 'number') {
    return { kind: kindForOracleNumber(reply.vendorCode), details: oracleErrorDetails(reply.vendorCode, reply.message, undefined) ?? undefined }
  }
  if ((presetId === 'mysql' || presetId === 'oceanbase-mysql') && typeof reply.vendorCode === 'number') {
    const kind = kindForMysqlError(reply.vendorCode, reply.sqlState ?? undefined, reply.message)
    const details = mysqlErrorDetails(reply.vendorCode, reply.message)
    return { ...(kind === undefined ? {} : { kind }), ...(details === undefined ? {} : { details }) }
  }
  return {}
}
