/** Native OceanBase MySQL DriverPack manifest. Oracle mode is deliberately JDBC-backed. */
import {
  driverId, productBadgeIcon, productId, type DriverManifest, type FieldSpec, type ProductManifest,
} from '@dsh-data-center/driver-sdk/wire'
import { mysqlAuthoring, mysqlFeatures } from '@dsh-data-center/database-kit/mysql'
import { oceanBaseCredentialFields } from '@dsh-data-center/database-kit/oceanbase'

export const OCEANBASE_DRIVER_ID = 'oceanbase'
export const OCEANBASE_DRIVER_VERSION = '1.0.0'

function connectionFields(): FieldSpec[] {
  return [
    {
      key: 'host', label: '主机', kind: 'text', role: 'host', required: true, default: 'localhost', placeholder: 'localhost',
      help: 'OBServer 或 ODP 的地址。',
    },
    {
      key: 'port', label: '端口', kind: 'integer', role: 'port', min: 1, max: 65535,
      placeholder: '直连 2881 / ODP 2883',
      help: '可留空：直连 OBServer 使用 2881，经 ODP 使用 2883；部署使用其他端口时必须填写。',
    },
    ...oceanBaseCredentialFields(),
    {
      key: 'database', label: '数据库', kind: 'text', role: 'database', required: false,
      help: '可留空；留空时每个 SQL 标签都要先在工具栏选择数据库才能执行。',
    },
    {
      key: 'tls', label: 'TLS', kind: 'enum', default: 'disabled',
      options: [
        { value: 'disabled', label: '禁用（明文传输密码，不安全）' },
        { value: 'prefer', label: '优先 TLS（不校验证书；握手失败回退明文）' },
        { value: 'require', label: '要求 TLS（只加密，不校验证书）' },
        { value: 'verify-ca', label: '校验证书链（不校验主机名）' },
        { value: 'verify-full', label: '校验证书链与主机名' },
      ],
      help: '默认 disabled：不协商 TLS，连接与凭据以明文传输。生产或不可信网络建议改选 verify-full（校验证书链与主机名，sslCa 留空时使用系统根证书）；verify-ca 只校验链，require 只加密，prefer 可回退明文。',
      section: 'TLS',
    },
    { key: 'sslCa', label: 'CA 证书', kind: 'path', role: 'path', placeholder: '/path/to/ca.pem', help: '受信任 CA 的 PEM 文件；verify-ca / verify-full 用它校验服务器证书链。', section: 'TLS', visibleWhen: { field: 'tls', notEquals: 'disabled' } },
    { key: 'sslCert', label: '客户端证书', kind: 'path', role: 'path', placeholder: '/path/to/client-cert.pem', help: '客户端证书（PEM），服务器要求双向 TLS 时填写。', section: 'TLS', visibleWhen: { field: 'tls', notEquals: 'disabled' } },
    { key: 'sslKey', label: '客户端私钥', kind: 'path', role: 'path', placeholder: '/path/to/client-key.pem', help: '客户端私钥（PEM），与 sslCert 配对。', section: 'TLS', visibleWhen: { field: 'tls', notEquals: 'disabled' } },
  ]
}

const mysqlProduct: ProductManifest = {
  id: productId('oceanbase-mysql'),
  label: 'OceanBase（MySQL 模式）',
  description: '原生连接 OceanBase MySQL 兼容租户，可直接连接 OBServer 或经 ODP / OBProxy 路由。',
  icon: productBadgeIcon('OB', '#0A6EBD'),
  namespaces: [{ key: 'database', label: '数据库', required: true }],
  fields: connectionFields(),
  secretSlots: [{ key: 'password', label: '密码', required: false }],
  authoring: {
    ...mysqlAuthoring,
    statementCategories: { ...mysqlAuthoring.statementCategories },
    keywords: [...mysqlAuthoring.keywords],
  },
  defaultOptions: { access: 'observer', tls: 'disabled' },
  features: mysqlFeatures,
}

export const manifest: DriverManifest = {
  apiVersion: 3,
  id: driverId(OCEANBASE_DRIVER_ID),
  version: OCEANBASE_DRIVER_VERSION,
  label: 'OceanBase',
  products: [mysqlProduct],
}
