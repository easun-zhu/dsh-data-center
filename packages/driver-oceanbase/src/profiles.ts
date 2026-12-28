import type { MysqlProductProfile } from '@dsh-data-center/database-kit/mysql'
import { mysqlFeatures } from '@dsh-data-center/database-kit/mysql'

export const OCEANBASE_PRODUCT_ID = 'oceanbase-mysql'

export const OCEANBASE_MYSQL_PROFILE: MysqlProductProfile = {
  productId: OCEANBASE_PRODUCT_ID,
  label: 'OceanBase（MySQL 模式）',
  description: 'OceanBase MySQL 兼容模式，经 OBServer 或 ODP 连接。',
  defaultOptions: { access: 'observer', tls: 'disabled' },
  analyzeGate: { kind: 'probe' },
  statementTimeout: 'ob_query_timeout',
  features: mysqlFeatures,
  serverCheck: {
    sql: 'SELECT @@ob_compatibility_mode AS compatibility_mode',
    column: 'compatibility_mode',
    expected: 'MYSQL',
    message: 'This connection requires an OceanBase tenant in MySQL compatibility mode; use the OceanBase Oracle JDBC preset for an Oracle tenant.',
  },
}
