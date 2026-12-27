/** Product-runtime profile: the few differences between MySQL and OceanBase (MySQL mode). */
import type { JsonObject } from '@dsh-data-center/driver-sdk/wire'

export type MysqlProductId = 'mysql' | 'oceanbase-mysql'

export interface MysqlProductProfile {
  readonly productId: MysqlProductId
  readonly label: string
  readonly description: string
  readonly defaultOptions: JsonObject
  /** Native MySQL gates EXPLAIN ANALYZE by version; OceanBase is probed because its version prefix is not a capability. */
  readonly analyzeGate:
    | { readonly kind: 'version'; readonly minimum: readonly [number, number, number] }
    | { readonly kind: 'probe' }
  /**
   * How the pack bounds a statement on the server from `timeouts.statementMs`. MySQL's
   * `max_execution_time` (milliseconds) covers top-level SELECT statements only. OceanBase's
   * `ob_query_timeout` (microseconds, per the manual) is set on a best-effort basis: the statement is
   * documented but not yet verified against a live tenant, and a refusal leaves the Host's timer as the bound.
   */
  readonly statementTimeout: 'max_execution_time' | 'ob_query_timeout' | 'none'
}

export const MYSQL_PRODUCT_IDS: readonly MysqlProductId[] = Object.freeze(['mysql', 'oceanbase-mysql'])

export const MYSQL_PROFILES: Readonly<Record<MysqlProductId, MysqlProductProfile>> = Object.freeze({
  'mysql': {
    productId: 'mysql',
    label: 'MySQL 数据库',
    description: 'MySQL（5.7 / 8.x）数据库连接。',
    defaultOptions: { port: 3306, tls: 'verify-full' },
    analyzeGate: { kind: 'version', minimum: [8, 0, 18] },
    statementTimeout: 'max_execution_time',
  },
  'oceanbase-mysql': {
    productId: 'oceanbase-mysql',
    label: 'OceanBase（MySQL 模式）',
    description: 'OceanBase 数据库 MySQL 兼容模式（经 MySQL 协议连接；部分版本不支持的探测项会在能力探测时降级）。',
    defaultOptions: { port: 3306, tls: 'verify-full' },
    analyzeGate: { kind: 'probe' },
    statementTimeout: 'ob_query_timeout',
  },
})

export function isMysqlProductId(value: string): value is MysqlProductId {
  return value === 'mysql' || value === 'oceanbase-mysql'
}
