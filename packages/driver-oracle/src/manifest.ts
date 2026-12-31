/** Native Oracle Thin DriverPack. OceanBase Oracle is an OceanBase-family JDBC connection. */
import type { DriverManifest, FieldSpec, ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import { driverId, productBadgeIcon, productId } from '@dsh-data-center/driver-sdk/wire'
import { oracleAuthoring, oracleProtocolFeatures } from '@dsh-data-center/database-kit/oracle'

const zh = (text: string) => ({ zh: text, en: text })

export { IMPLICIT_COMMIT_KEYWORDS, oracleAuthoring } from '@dsh-data-center/database-kit/oracle'

const fields: readonly FieldSpec[] = [
  { key: 'host', label: zh('主机'), kind: 'text', role: 'host', required: true, default: 'localhost', placeholder: 'localhost', help: zh('主机名或 IPv4 地址，不包含协议、端口或路径。') },
  { key: 'port', label: zh('端口'), kind: 'integer', role: 'port', min: 1, max: 65535, default: 1521 },
  { key: 'user', label: zh('用户'), kind: 'text', role: 'user', required: true, placeholder: 'scott' },
  { key: 'service', label: zh('服务名'), kind: 'text', role: 'service', required: true, placeholder: 'XEPDB1', help: zh('Easy Connect 的 service name；连接串为 host:port/service。') },
  { key: 'schema', label: zh('模式'), kind: 'text', role: 'database', required: false, placeholder: '当前用户的默认模式', help: zh('可选；运行时以 CURRENT_SCHEMA 切换，不改变连接用户。小写名会在服务端拒绝时按大写重试。') },
  {
    key: 'tls', label: 'TLS', kind: 'enum', default: 'disabled',
    options: [
      { value: 'disabled', label: zh('禁用（明文传输凭据，不安全）') },
      { value: 'prefer', label: zh('优先') },
      { value: 'require', label: zh('要求') },
    ],
    help: zh('默认 disabled：使用明文 TCP，连接与凭据以明文传输。生产或不可信网络建议改选 require（只使用 TCPS）；Oracle 当前不提供系统信任库下的 verify-full。'),
  },
]

const product: ProductManifest = {
  id: productId('oracle'),
  label: zh('Oracle Database'),
  description: zh('通过 node-oracledb Thin 连接 Oracle Database 12c 及以上版本。'),
  icon: productBadgeIcon('OR', '#C74634'),
  namespaces: [{ key: 'schema', label: zh('模式') }],
  fields,
  secretSlots: [{ key: 'password', label: zh('密码'), required: false }],
  authoring: oracleAuthoring,
  features: oracleProtocolFeatures,
}

export const oracleManifest: DriverManifest = {
  apiVersion: 3,
  id: driverId('oracledb'),
  version: '2.0.2',
  label: zh('Oracle Thin'),
  products: [product],
}

export const ORACLE_PRODUCT_IDS: readonly ['oracle'] = ['oracle']
