/** Restored read-only value viewer: text with line numbers, JSON tree, hex dump and binary image preview. */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { t } from '../i18n.ts'
import { Modal, copyText, cx } from './ui.tsx'
import { buildJsonTree, clipForView, copyPayload, hexDump, initialMode, prettyJson, previewValue, type JsonNode, type ValueMode } from './value-format.ts'
import { truncatedNotice } from './cell-display.ts'

const HEX_ROWS_SHOWN = 512
function modeLabel(mode: ValueMode): string {
  switch (mode) {
    case 'text': return t('文本')
    case 'json': return 'JSON'
    case 'hex': return t('十六进制')
    case 'image': return t('图片')
  }
}

export function ValueViewer({ column, value, rowIndex, onClose }: { readonly column: ColumnMetadata; readonly value: CellValue; readonly rowIndex: number; readonly onClose: () => void }): ReactNode {
  const preview = useMemo(() => previewValue(value), [value])
  const [mode, setMode] = useState<ValueMode>(() => initialMode(preview))
  const [wrap, setWrap] = useState(true)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(['$']))
  const [notice, setNotice] = useState('')
  const [imageUrl, setImageUrl] = useState<string>()
  const previewKey = `${value.kind}:${JSON.stringify(value)}`
  useEffect(() => { setMode(initialMode(preview)); setExpanded(new Set(['$'])); setNotice('') }, [previewKey])
  useEffect(() => {
    if (preview.imageMime === undefined) { setImageUrl(undefined); return }
    const url = URL.createObjectURL(new Blob([new Uint8Array(preview.bytes)], { type: preview.imageMime }))
    setImageUrl(url)
    return () => { URL.revokeObjectURL(url); setImageUrl(undefined) }
  }, [preview])

  const availableModes: readonly ValueMode[] = ['text', 'json', 'hex', ...(preview.imageMime === undefined ? [] : ['image' as const])].filter((candidate) => candidate !== 'json' || preview.jsonAvailable) as readonly ValueMode[]
  const shown = clipForView(preview.text)
  const lines = shown.text.split('\n')
  const rows = useMemo(() => hexDump(preview.bytes, HEX_ROWS_SHOWN), [preview])
  const tree = useMemo(() => preview.jsonAvailable ? buildJsonTree(preview.jsonValue) : { root: null, count: 0, truncated: false }, [preview])
  const copied = async (what: 'value' | 'json' | 'hex'): Promise<void> => {
    const ok = await copyText(copyPayload(value, what))
    setNotice(ok ? t('已复制') : t('复制失败（浏览器未允许剪贴板）'))
    setTimeout(() => setNotice(''), 1600)
  }
  const copyPath = async (path: string): Promise<void> => {
    const ok = await copyText(path)
    setNotice(ok ? t('已复制路径 {path}', { path }) : t('复制失败（浏览器未允许剪贴板）'))
    setTimeout(() => setNotice(''), 1600)
  }
  const renderNode = (node: JsonNode, depth: number): ReactNode => {
    const open = expanded.has(node.path); const branch = node.children.length > 0
    return (
      <div key={node.path} style={{ whiteSpace: 'nowrap' }} data-dc-json-node={node.path} data-dc-json-type={node.type}>
        <span style={{ display: 'inline-block', width: 14 + depth * 14 }} aria-hidden="true" />
        {branch ? <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px' }} aria-expanded={open} aria-label={open ? t('折叠') : t('展开')}
          onClick={() => setExpanded((current) => { const next = new Set(current); if (open) next.delete(node.path); else next.add(node.path); return next })}>{open ? '▾' : '▸'}</button>
          : <span style={{ display: 'inline-block', width: 24 }} aria-hidden="true" />}
        <span className="dc-mono">{node.label}</span>
        {node.value !== undefined && <span className="dc-mono" style={{ marginLeft: 6, color: 'var(--dsw-alias-label-secondary)' }}>{node.value}</span>}
        <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px', opacity: 0.6 }} title={t('复制 JSON 路径')} aria-label={t('复制 JSON 路径')}
          data-dc-json-copy-path={node.path} onClick={() => { void copyPath(node.path) }}>{'{ }'}</button>
        {branch && open && <div>{node.children.map((child) => renderNode(child, depth + 1))}</div>}
      </div>
    )
  }

  return (
    <Modal title={t('查看值：{name}', { name: column.name })} onClose={onClose} wide>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-dc-value-viewer="" data-dc-value-mode={mode}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="dc-mono" style={{ fontWeight: 600 }}>{column.name}</span>
          <span className="dc-muted">{column.logicalType} / {column.nativeType} · {t('第 {row} 行', { row: rowIndex + 1 })}</span>
          <span className="dc-muted" data-dc-value-size="">{value.kind === 'bytes' ? t('{count} 字节', { count: preview.bytes.length }) : t('{count} 字符', { count: preview.text.length })}</span>
          {value.kind === 'null' && <span className="dc-muted">NULL</span>}
          {truncatedNotice(value) !== undefined && <span className="dc-warn" data-dc-value-truncated="">{truncatedNotice(value)}</span>}
          <span style={{ flex: 1 }} />
          <div role="radiogroup" aria-label={t('查看模式')} style={{ display: 'flex', gap: 2 }}>
            {availableModes.map((candidate) => (
              <button key={candidate} type="button" role="radio" aria-checked={mode === candidate} className={cx('dc-btn dc-btn-ghost', mode === candidate && 'dc-tab-active')}
                style={{ padding: '0 8px' }} data-dc-value-mode-button={candidate} onClick={() => setMode(candidate)}>{modeLabel(candidate)}</button>
            ))}
          </div>
        </div>

        {mode === 'text' && (
          <>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <label className="dc-muted"><input type="checkbox" checked={wrap} onChange={(event) => setWrap(event.currentTarget.checked)} data-dc-value-wrap="" /> {t('自动换行')}</label>
              {shown.clipped && <span className="dc-error" data-dc-value-clipped="">{t('仅显示前 {shown} / {total} 字符；复制仍使用完整值。', { shown: shown.text.length, total: preview.text.length })}</span>}
            </div>
            <div className="dc-box" style={{ maxHeight: '55vh', overflow: 'auto' }}>
              {lines.length > 1 ? (
                <table className="dc-table dc-mono" style={{ width: '100%' }} data-dc-value-lines="">
                  <tbody>{lines.map((line, index) => <tr key={index}><td className="dc-td dc-muted" style={{ textAlign: 'right', width: 1, padding: '0 6px', position: 'sticky', left: 0, background: 'var(--dsw-alias-bg-base)' }}>{index + 1}</td><td className="dc-td" style={{ whiteSpace: wrap ? 'pre-wrap' : 'pre', padding: '0 6px' }}>{line === '' ? ' ' : line}</td></tr>)}</tbody>
                </table>
              ) : <pre className="dc-pre" style={{ margin: 0, padding: '4px 8px', whiteSpace: wrap ? 'pre-wrap' : 'pre' }}>{shown.text === '' ? ' ' : shown.text}</pre>}
            </div>
          </>
        )}

        {mode === 'json' && tree.root !== null && (
          <>
            <div className="dc-muted">{t('展开节点查看结构，或复制 JSON 路径。')}{tree.truncated && <span className="dc-error" data-dc-json-truncated="">{' '}{t('树已截断；原始 JSON 仍可复制。')}</span>}</div>
            <div className="dc-box" style={{ maxHeight: '55vh', overflow: 'auto', padding: '2px 4px' }} data-dc-json-tree="">{renderNode(tree.root, 0)}</div>
            <details data-dc-json-raw=""><summary className="dc-muted">{t('原始 JSON')}</summary><pre className="dc-pre" style={{ margin: 0, padding: '4px 8px' }}>{value.kind === 'json' ? value.raw : prettyJson(preview.jsonValue)}</pre></details>
          </>
        )}
        {mode === 'hex' && (
          <>
            <div className="dc-muted">{t('按字节查看；每行 16 字节。')}{preview.bytes.length > HEX_ROWS_SHOWN * 16 && <span className="dc-error" data-dc-hex-clipped="">{' '}{t('仅显示前 {bytes} 字节。', { bytes: HEX_ROWS_SHOWN * 16 })}</span>}</div>
            <div className="dc-box" style={{ maxHeight: '55vh', overflow: 'auto' }} data-dc-hex-dump="">
              <table className="dc-table dc-mono" style={{ width: '100%' }}>
                <thead><tr><th className="dc-th">{t('偏移')}</th><th className="dc-th">{t('十六进制')}</th><th className="dc-th">ASCII</th></tr></thead>
                <tbody>{rows.map((row) => <tr key={row.offset}><td className="dc-td dc-muted">{row.offset}</td><td className="dc-td" style={{ whiteSpace: 'pre' }}>{row.hex}</td><td className="dc-td" style={{ whiteSpace: 'pre' }}>{row.ascii}</td></tr>)}</tbody>
              </table>
            </div>
          </>
        )}
        {mode === 'image' && preview.imageMime !== undefined && imageUrl !== undefined && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }} data-dc-value-image="">
            <span className="dc-muted">{preview.imageMime} · {t('{count} 字节', { count: preview.bytes.length })}</span>
            <img src={imageUrl} alt={t('{name} 的图片值', { name: column.name })} style={{ maxWidth: '100%', maxHeight: '50vh', border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} />
          </div>
        )}

        {notice !== '' && <div className="dc-ok" role="status" data-dc-value-notice="">{notice}</div>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
          <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void copied('value')} data-dc-value-copy="">{t('复制值')}</button>
          <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void copied('json')} data-dc-value-copy-json="">{t('复制 JSON')}</button>
          <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void copied('hex')} data-dc-value-copy-hex="">{t('复制十六进制')}</button>
          <span style={{ flex: 1 }} />
          <button type="button" className="dc-btn" onClick={onClose} data-dc-value-cancel="">{t('关闭')}</button>
        </div>
      </div>
    </Modal>
  )
}
