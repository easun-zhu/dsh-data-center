/** Native MySQL is the only product owned by this pack; OceanBase has its own driver pack. */
import type { MysqlProductProfile } from '@dsh-data-center/database-kit/mysql-knowledge'
import { mysqlFeatures } from '@dsh-data-center/database-kit/mysql-knowledge'

export type MysqlProductId = 'mysql'
export const MYSQL_PRODUCT_IDS: readonly MysqlProductId[] = Object.freeze(['mysql'])

export const MYSQL_PROFILES: Readonly<Record<MysqlProductId, MysqlProductProfile>> = Object.freeze({
  mysql: {
    productId: 'mysql',
    label: 'MySQL 数据库',
    description: 'MySQL（5.7 / 8.x）数据库连接。',
    defaultOptions: { port: 3306, tls: 'disabled' },
    analyzeGate: { kind: 'version', minimum: [8, 0, 18] },
    statementTimeout: 'max_execution_time',
    features: mysqlFeatures,
  },
})

export function isMysqlProductId(value: string): value is MysqlProductId {
  return value === 'mysql'
}
