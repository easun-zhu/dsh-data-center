/** v2 connection-file import: strict local validation, a preview of what will be written, then the Host import (sequential, never overwriting). */
import type { ReactNode } from 'react'
import type { ConnectionView, ConnectionsExport } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { errorText, Modal, ui } from './ui.tsx'

const COLORS = ['business', 'success', 'warn', 'error', 'neutral']

export function importEntryIssue(item: unknown): string | undefined {
  if (typeof item !== 'object' || item === null) return '条目不是对象'
  const entry = item as Record<string, unknown>
  if (typeof entry.name !== 'string' || entry.name.trim() === '') return '缺少名称'
  if (typeof entry.driverId !== 'string' || entry.driverId === '' || typeof entry.productId !== 'string' || entry.productId === '') return '缺少驱动 / 产品标识'
  if (typeof entry.options !== 'object' || entry.options === null || Array.isArray(entry.options)) return '连接选项不是对象'
  if (typeof entry.secretBindings !== 'object' || entry.secretBindings === null || Array.isArray(entry.secretBindings)) return '凭据绑定不是对象'
  for (const binding of Object.values(entry.secretBindings as Record<string, unknown>)) {
    if (typeof binding !== 'object' || binding === null) return '凭据绑定无效'
    const kind = (binding as Record<string, unknown>).kind
    if (kind !== 'record' && kind !== 'env') return '凭据绑定类型无效'
    if (kind === 'env' && typeof (binding as Record<string, unknown>).ref !== 'string') return '环境变量引用无效'
  }
  if (typeof entry.readOnly !== 'boolean') return '只读标记无效'
  if (typeof entry.color !== 'string' || !COLORS.includes(entry.color)) return '环境颜色无效'
  if (entry.environment !== undefined && typeof entry.environment !== 'string') return '环境标签无效'
  return undefined
}

/** Parses and validates a v2 export file text; throws a `UiError`-compatible Error when it is not one. */
export function parseConnectionsExport(text: string): ConnectionsExport {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (cause) { throw new Error(`文件不是合法的 JSON：${cause instanceof Error ? cause.message : String(cause)}`) }
  const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  if (record === undefined || record.format !== 'dsh-data-center/connections' || record.version !== 2 || !Array.isArray(record.connections) || typeof record.exportedAt !== 'number') {
    throw new Error('这不是 dsh-data-center 的 v2 连接导出文件（需要 format=dsh-data-center/connections、version=2 与 connections 数组）。')
  }
  return parsed as ConnectionsExport
}

/** Browser download of the export as a pretty-printed JSON file. */
export function downloadConnections(file: ConnectionsExport): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `dsh-data-center-connections-v2-${new Date().toISOString().slice(0, 10)}.json`
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function ConnectionImportDialog({ file, busy, error, onClose, onConfirm }: {
  readonly file: ConnectionsExport
  readonly busy: boolean
  readonly error: UiError | undefined
  readonly onClose: () => void
  readonly onConfirm: () => Promise<void>
}): ReactNode {
  const { stores } = useWorkbench()
  const connections = useStoreSelector(stores.connections.store, (state) => state.connections)
  const entries = file.connections.map((item, index) => {
    const issue = importEntryIssue(item)
    const record = item as unknown as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name : '(未命名)'
    const duplicateExisting = connections.some((connection) => connection.name.toLowerCase() === name.toLowerCase())
    const duplicateEarlier = file.connections.slice(0, index).some((candidate) => typeof candidate.name === 'string' && candidate.name.toLowerCase() === name.toLowerCase())
    return { name, issue, duplicate: issue === undefined && (duplicateExisting || duplicateEarlier), index,
      driverId: typeof record.driverId === 'string' ? record.driverId : '', productId: typeof record.productId === 'string' ? record.productId : '' }
  })
  const invalidCount = entries.filter((entry) => entry.issue !== undefined).length
  return (
    <Modal title="导入连接（v2）" onClose={() => { if (!busy) onClose() }} wide>
      <div style={{ lineHeight: 1.6 }}>将导入 {file.connections.length} 个连接定义；文件不含密码，凭据记录型槽位需要导入后重新填写，环境变量引用会保留。</div>
      <div className="dc-muted" style={{ marginBottom: 4 }}>同名连接不会被覆盖：Host 会为导入项自动重命名（例如「名称 (2)」）。确认后才会写入。</div>
      <div style={{ maxHeight: '42vh', overflow: 'auto', borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-import-preview="">
        {entries.map((entry) => (
          <div key={entry.index} style={{ ...ui.row, alignItems: 'baseline', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)' }} data-dc-import-entry={entry.index} data-dc-import-status={entry.issue !== undefined ? 'invalid' : entry.duplicate ? 'rename' : 'new'}>
            <span className="dc-muted" style={{ width: 20 }}>{entry.index + 1}.</span>
            <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.name}</strong>
            <span className="dc-muted dc-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.driverId}/{entry.productId}</span>
            <span style={{ marginLeft: 'auto', flex: 'none' }} className={entry.issue === undefined ? 'dc-muted' : 'dc-error'}>{entry.issue ?? (entry.duplicate ? '同名 → 自动重命名' : '新增')}</span>
          </div>
        ))}
      </div>
      {invalidCount > 0 && <div className="dc-error" role="alert" style={{ marginTop: 4 }}>有 {invalidCount} 条无效条目；请修正文件后再导入，未写入任何连接。</div>}
      {error !== undefined && <div className="dc-error" role="alert" style={{ marginTop: 4 }}>{errorText(error)}</div>}
      <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
        <button type="button" className="dc-btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="dc-btn dc-btn-primary" disabled={busy || invalidCount > 0} onClick={() => void onConfirm()} data-dc-import-confirm="">{busy ? '导入中…' : '确认导入'}</button>
      </div>
    </Modal>
  )
}
