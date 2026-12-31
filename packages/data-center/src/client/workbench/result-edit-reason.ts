import type { ResultEditUnavailableReason } from '../../shared/types.ts'
import { t } from '../i18n.ts'

export function resultEditUnavailableText(reason: ResultEditUnavailableReason): string {
  switch (reason) {
    case 'not-simple-select': return t('只有单表直接查询的结果可以编辑；JOIN、子查询、表达式、聚合和集合操作不支持。')
    case 'not-base-table': return t('目标不是可编辑的基础表。')
    case 'columns-not-mappable': return t('结果列无法准确映射到真实表字段。')
    case 'no-row-identity': return t('该表没有主键、rowid 或可确认的唯一键，已保持只读。')
    case 'identity-not-projected': return t('结果集没有包含完整的行定位键字段，无法安全修改或删除。')
    case 'read-only': return t('当前连接或账号只读，不能修改数据。')
    case 'driver-unsupported': return t('当前驱动没有声明数据编辑能力。')
    case 'metadata-unavailable': return t('当前驱动无法提供足够的表结构元数据。')
  }
}
