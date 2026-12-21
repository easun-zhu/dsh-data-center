/** Driver-normalized execution plan shared by the plan result tab and the AI explain tool card. */
import type { ReactNode } from 'react'
import type { PlanTree } from '@dsh-data-center/driver-sdk/wire'

const num = (value: number | undefined): string => value === undefined ? '' : `≈${value}`

export function PlanTreeTable({ tree, analyze = false, compact = false }: { readonly tree: PlanTree; readonly analyze?: boolean; readonly compact?: boolean }): ReactNode {
  return (
    <div data-dc-plan-tree-wrap="" style={{ minWidth: 0 }}>
      <table className="dc-table" style={{ width: '100%' }} data-dc-plan-tree="">
        <thead>
          <tr>
            <th className="dc-th">操作</th>
            {!compact && <th className="dc-th">表</th>}
            {!compact && <th className="dc-th">索引 / 访问方式</th>}
            <th className="dc-th" style={{ textAlign: 'right' }}>估计行</th>
            {analyze && <th className="dc-th" style={{ textAlign: 'right' }}>实际行</th>}
            {analyze && <th className="dc-th" style={{ textAlign: 'right' }}>实际耗时</th>}
            <th className="dc-th" style={{ textAlign: 'right' }}>成本</th>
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
          <span className="dc-muted">涉及对象</span>
          {tree.tables.map((table) => (
            <span key={table.name} className="dc-pill dc-mono" title={[table.estimatedRows === undefined ? '' : `估计 ${table.estimatedRows} 行`, table.actualRows === undefined ? '' : `实际 ${table.actualRows} 行`, table.index ?? ''].filter(Boolean).join(' · ')}>
              {table.name}{table.index === undefined ? '' : ` · ${table.index}`}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
