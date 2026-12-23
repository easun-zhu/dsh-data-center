/** Driver-normalized execution plan shared by the plan result tab and the AI explain tool card. */
import type { ReactNode } from 'react'
import type { PlanTree } from '@dsh-data-center/driver-sdk/wire'
import { t } from '../i18n.ts'

const num = (value: number | undefined): string => value === undefined ? '' : `≈${value}`

export function PlanTreeTable({ tree, analyze = false, compact = false }: { readonly tree: PlanTree; readonly analyze?: boolean; readonly compact?: boolean }): ReactNode {
  return (
    <div data-dc-plan-tree-wrap="" style={{ minWidth: 0 }}>
      <table className="dc-table" style={{ width: '100%' }} data-dc-plan-tree="">
        <thead>
          <tr>
            <th className="dc-th">{t('操作')}</th>
            {!compact && <th className="dc-th">{t('表')}</th>}
            {!compact && <th className="dc-th">{t('索引 / 访问方式')}</th>}
            <th className="dc-th" style={{ textAlign: 'right' }}>{t('估计行')}</th>
            {analyze && <th className="dc-th" style={{ textAlign: 'right' }}>{t('实际行')}</th>}
            {analyze && <th className="dc-th" style={{ textAlign: 'right' }}>{t('实际耗时')}</th>}
            <th className="dc-th" style={{ textAlign: 'right' }}>{t('成本')}</th>
          </tr>
        </thead>
        <tbody>
          {tree.nodes.map((node, index) => (
            <tr key={index} data-dc-plan-depth={node.depth}>
              <td className="dc-td dc-mono" style={{ whiteSpace: 'nowrap' }}>
                <span style={{ display: 'inline-block', width: Math.min(node.depth, 16) * 14 }} aria-hidden="true">{node.depth > 0 ? '└ ' : ''}</span>
                {node.operation}
              </td>
              {!compact && <td className="dc-td dc-mono">{node.table ?? ''}</td>}
              {!compact && <td className="dc-td dc-mono dc-muted">{node.index ?? ''}</td>}
              <td className="dc-td" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{num(node.estimatedRows)}</td>
              {analyze && <td className="dc-td" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{num(node.actualRows)}</td>}
              {analyze && <td className="dc-td dc-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{node.actualTimeMs === undefined ? '' : `${node.actualTimeMs} ms`}</td>}
              <td className="dc-td dc-muted" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{node.cost ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!compact && tree.tables.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginTop: 6 }} data-dc-plan-tables="">
          <span className="dc-muted">{t('涉及对象')}</span>
          {tree.tables.map((table) => (
            <span key={table.name} className="dc-pill dc-mono" title={[table.estimatedRows === undefined ? '' : t('估计 {count} 行', { count: table.estimatedRows }), table.actualRows === undefined ? '' : t('实际 {count} 行', { count: table.actualRows }), table.index ?? ''].filter(Boolean).join(' · ')}>
              {table.name}{table.index === undefined ? '' : ` · ${table.index}`}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
