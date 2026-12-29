/** Read-only current-row viewer: field name, value and column description in one table. */
import { useEffect, useState, type ReactNode } from 'react'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { displayValue } from '@dsh-data-center/driver-sdk/cells'
import type { TargetRequest, TargetScope } from '../../shared/types.ts'
import { t } from '../i18n.ts'
import { clipText, columnDescription, truncatedNotice } from './cell-display.ts'
import { manifestFor } from './helpers.ts'
import { useWorkbench } from './bridge.ts'
import { resolveRowComments, type RowTableRef } from './row-comments.ts'
import { cx, Modal } from './ui.tsx'

/** A single cell stays bounded in the modal; the grid's value viewer remains available for oversized values. */
export const ROW_VIEW_VALUE_LIMIT = 32_768

const wrapCell = { verticalAlign: 'top', whiteSpace: 'normal', overflowWrap: 'anywhere' } as const

export function RowViewer({ columns, row, rowIndex, scope, statementSql, onClose }: {
  readonly columns: readonly ColumnMetadata[]
  readonly row: readonly CellValue[]
  readonly rowIndex: number
  readonly scope: TargetScope
  readonly statementSql?: string
  readonly onClose: () => void
}): ReactNode {
  const { stores } = useWorkbench()
  const [resolvedComments, setResolvedComments] = useState<Readonly<Record<number, string>>>({})
  useEffect(() => {
    let cancelled = false
    setResolvedComments({})
    const target: TargetRequest = {
      connectionId: scope.connectionId,
      expectedRevision: scope.connectionRevision,
      ...(scope.namespace.length === 0 ? {} : { namespace: [...scope.namespace] }),
    }
    const connection = stores.connections.connectionOf(scope.connectionId)
    const profile = connection === undefined
      ? undefined
      : manifestFor(stores.connections.store.get().drivers, connection.driverId, connection.productId)?.authoring
    let defaultSchema: string | undefined = scope.namespace[0]
    const describe = async (schema: string, table: string): Promise<readonly ColumnMetadata[] | undefined> => {
      try { return (await stores.catalog.describe(target, { namespace: [schema], name: table })).object.columns }
      catch { return undefined }
    }
    const loadTable = async (ref: RowTableRef): Promise<readonly ColumnMetadata[] | undefined> => {
      const schema = ref.schema ?? defaultSchema
      if (schema === undefined || schema === '') return undefined
      const direct = await describe(schema, ref.name)
      if (direct !== undefined) return direct
      // Lowercase / differently-cased SQL names (Oracle especially) are matched against the
      // catalog's real spelling before giving up on the description.
      const namespaces = await stores.catalog.namespaces(target).catch(() => [])
      const actualSchema = namespaces.find((name) => name === schema) ?? namespaces.find((name) => name.toLowerCase() === schema.toLowerCase()) ?? schema
      if (actualSchema !== schema) {
        const retried = await describe(actualSchema, ref.name)
        if (retried !== undefined) return retried
      }
      const listed = await stores.catalog.objects(target, actualSchema).catch(() => undefined)
      const match = listed?.items.find((object) => (object.kind === 'table' || object.kind === 'view' || object.kind === 'materialized-view' || object.kind === 'foreign-table')
        && (object.name === ref.name || object.name.toLowerCase() === ref.name.toLowerCase()))
      return match === undefined ? undefined : describe(match.schema ?? actualSchema, match.name)
    }
    const run = async (): Promise<void> => {
      if (defaultSchema === undefined || defaultSchema === '') {
        defaultSchema = (await stores.catalog.defaultNamespace(target).catch(() => undefined))
          ?? (await stores.catalog.namespaces(target).catch(() => []))[0]
      }
      const comments = await resolveRowComments({
        columns,
        ...(statementSql === undefined ? {} : { statementSql }),
        ...(profile === undefined ? {} : { profile }),
        loadTable,
      })
      if (!cancelled) setResolvedComments(comments)
    }
    void run().catch(() => undefined)
    return () => { cancelled = true }
  }, [columns, statementSql, scope, stores])
  const title = t('查看当前行：第 {row} 行', { row: rowIndex + 1 })
  return (
    <Modal title={title} onClose={onClose} width={1080} testId="row-viewer">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-dc-row-viewer="">
        <div
          className="dc-box"
          style={{
            maxHeight: 'max(160px, min(72vh, calc(100vh - 180px)))',
            overflow: 'auto',
            overscrollBehavior: 'contain',
            scrollbarGutter: 'stable',
          }}
          data-dc-row-viewer-scroll=""
        >
          <table className="dc-table" style={{ width: '100%', tableLayout: 'fixed' }} data-dc-row-viewer-table="">
            <colgroup>
              <col style={{ width: '24%' }} />
              <col style={{ width: '44%' }} />
              <col style={{ width: '32%' }} />
            </colgroup>
            <thead>
              <tr>
                <th className="dc-th">{t('字段名')}</th>
                <th className="dc-th">{t('值')}</th>
                <th className="dc-th">{t('描述')}</th>
              </tr>
            </thead>
            <tbody>
              {columns.map((column, index) => {
                const cell = row[index] ?? { kind: 'null' as const }
                const raw = displayValue(cell)
                const shown = clipText(raw, ROW_VIEW_VALUE_LIMIT)
                const truncated = truncatedNotice(cell)
                const description = columnDescription(column)
                const comment = description.comment ?? resolvedComments[index]?.trim() ?? ''
                return (
                  <tr key={`${String(column.ordinal)}-${column.name}-${String(index)}`} data-dc-row-viewer-field={column.name}>
                    <td className="dc-td dc-mono" style={{ ...wrapCell, fontWeight: 600 }}>
                      {column.name}
                    </td>
                    <td className={cx('dc-td dc-mono', cell.kind === 'null' && 'dc-muted')} style={wrapCell} data-dc-row-viewer-value="">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{raw === '' ? "''" : shown.text}</span>
                        {truncated !== undefined && <span className="dc-warn">{truncated}</span>}
                        {shown.clipped && (
                          <span className="dc-muted">
                            {t('仅显示前 {shown} / {total} 字符；可双击原单元格打开值查看器。', { shown: Math.min(raw.length, ROW_VIEW_VALUE_LIMIT), total: raw.length })}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="dc-td" style={wrapCell}>
                      <div data-dc-row-viewer-description="" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{comment}</div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button type="button" className="dc-btn" onClick={onClose} data-dc-row-viewer-close="">{t('关闭')}</button>
        </div>
      </div>
    </Modal>
  )
}
