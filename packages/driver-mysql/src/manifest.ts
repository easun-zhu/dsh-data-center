/** Static native MySQL DriverPack manifest. OceanBase is a separate product family and pack. */
import { driverId, productBadgeIcon, productId, type DriverManifest, type FieldSpec, type ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import { mysqlAuthoring, mysqlFeatures } from '@dsh-data-center/database-kit/mysql'
import { MYSQL_PROFILES } from './profiles.ts'

export const MYSQL_DRIVER_ID = 'mysql2'
export const MYSQL_DRIVER_VERSION = '2.0.0'

export { IMPLICIT_COMMIT_KEYWORDS, mysqlAuthoring, mysqlFeatures as declaredFeatures } from '@dsh-data-center/database-kit/mysql'

function connectionFields(): FieldSpec[] {
  return [
    { key: 'host', label: '主机', kind: 'text', role: 'host', required: true, default: 'localhost', placeholder: 'localhost' },
    { key: 'port', label: '端口', kind: 'integer', role: 'port', default: 3306, min: 1, max: 65535 },
    { key: 'user', label: '用户', kind: 'text', role: 'user', required: true },
    { key: 'database', label: '数据库', kind: 'text', role: 'database', required: false, help: '可留空；留空时每个 SQL 标签都要先在工具栏选择数据库才能执行。' },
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

function productManifest(): ProductManifest {
  const profile = MYSQL_PROFILES.mysql
  return {
    id: productId('mysql'),
    label: profile.label,
    description: profile.description,
    icon: productBadgeIcon('MY', '#00758F'),
    namespaces: [{ key: 'database', label: '数据库', required: true }],
    fields: connectionFields(),
    secretSlots: [{ key: 'password', label: '密码', required: false }],
    authoring: {
      ...mysqlAuthoring,
      statementCategories: { ...mysqlAuthoring.statementCategories },
      keywords: [...mysqlAuthoring.keywords],
    },
    defaultOptions: { ...profile.defaultOptions },
    features: mysqlFeatures,
  }
}

export const manifest: DriverManifest = {
  apiVersion: 3,
  id: driverId(MYSQL_DRIVER_ID),
  version: MYSQL_DRIVER_VERSION,
  label: 'MySQL',
  products: [productManifest()],
}
