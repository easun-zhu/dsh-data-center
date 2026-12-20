/**
 * The value viewer and the multi-line value editor (M4 round 7, D26): one dialog, two modes. View mode
 * (the result grid: double-click, Enter on the focused cell, the cell's menu) is read-only and opens in
 * the mode the value *is* — text / JSON / hex / image, judged by `value-model.ts` — with a switch for the
 * others. Edit mode (the edit grid's cell) offers text, JSON and hex: the text is judged by the current
 * value's type exactly as the inline input is (`parseEditedValue`), Save writes back through the same
 * `setCell` the inline input uses, so the preview and the apply never see a second kind of edit. Large
 * text is clipped for rendering only; the copy actions always take the whole value.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { EditValue } from '../../shared/index.ts'
import { Modal } from './Modal.tsx'
import { cx } from './styles.ts'
import { copyText } from './clipboard.ts'
import type { Translate } from './registry.ts'
import { clipForView, editTextOf, hexDump, jsonTree, parseEditedValue, prettyJson, previewValue, utf8Bytes, type JsonNode, type ValueMode } from './value-model.ts'

export interface ValueViewerProps {
  readonly t: Translate
  readonly column: string
  readonly type?: string
  readonly value: unknown
  /** Edit mode: Save is offered and hands the parsed value to the edit set; absent = read-only (the result grid). */
  readonly onSave?: (value: EditValue) => void
  readonly onClose: () => void
}

const MODES: readonly ValueMode[] = ['text', 'json', 'hex', 'image']
const HEX_ROWS_SHOWN = 512

export function ValueViewer(props: ValueViewerProps): ReactNode {
  const { t, column, type, value, onSave, onClose } = props
  const preview = useMemo(() => previewValue(value), [value])
  const editing = onSave !== undefined
  const [mode, setMode] = useState<ValueMode>(preview.mode)
  const [wrap, setWrap] = useState(true)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(['$']))
  const [text, setText] = useState(() => editTextOf(preview.mode, value as EditValue))
  const [notice, setNotice] = useState<string | null>(null)

  // The bytes of an image become an object URL for the image element; revoked when the dialog closes or the value changes.
  const imageUrl = useRef<string | null>(null)
  useEffect(() => {
    if (preview.image === null || preview.binary === null) return
    const url = URL.createObjectURL(new Blob([preview.binary as BlobPart], { type: preview.image.mime }))
    imageUrl.current = url
    return () => { URL.revokeObjectURL(url); imageUrl.current = null }
  }, [preview])

  const wholeText = value === null ? '' : typeof value === 'string' ? value : String(value)
  const current = value as EditValue
  const parsed = editing ? parseEditedValue(mode, text, current) : null
  const invalid = parsed !== null && !parsed.ok
  const changed = parsed !== null && parsed.ok && parsed.changed

  const copy = async (what: 'value' | 'json' | 'hex'): Promise<void> => {
    const payload = what === 'json' ? JSON.stringify(wholeText) : what === 'hex' ? Array.from(utf8Bytes(wholeText), (byte) => byte.toString(16).padStart(2, '0')).join('') : wholeText
    try {
      await navigator.clipboard.writeText(payload)
      setNotice(t('value.copied'))
    } catch {
      setNotice(t('value.copyFailed'))
    }
    setTimeout(() => { setNotice((current) => (current === t('value.copied') || current === t('value.copyFailed') ? null : current)) }, 1500)
  }
  const copyPath = async (path: string): Promise<void> => {
    setNotice((await copyText(path)) ? t('value.pathCopied', { path }) : t('value.copyFailed'))
    setTimeout(() => { setNotice((current) => (current === t('value.pathCopied', { path }) ? null : current)) }, 1500)
  }

  const textKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Tab') {
      // Tab indents (two spaces) instead of leaving the editor; Shift+Tab outdents the line's leading spaces.
      event.preventDefault()
      const area = event.currentTarget
      const { selectionStart, selectionEnd } = area
      if (event.shiftKey) {
        const lineStart = area.value.lastIndexOf('\n', selectionStart - 1) + 1
        const indent = /^ {1,2}/.exec(area.value.slice(lineStart))?.[0] ?? ''
        if (indent === '') return
        area.setRangeText('', lineStart, lineStart + indent.length, 'end')
      } else {
        const inserted = '  '
        area.setRangeText(inserted, selectionStart, selectionEnd, 'end')
        setText(area.value)
      }
      return
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && parsed?.ok && !invalid) {
      event.preventDefault()
      onSave?.(parsed.value)
      onClose()
    }
  }

  const save = (): void => {
    if (parsed === null || !parsed.ok) return
    if (changed) onSave?.(parsed.value)
    onClose()
  }

  const shown = mode === 'text' || mode === 'json' ? clipForView(wholeText) : null
  const tree = useMemo(() => (mode === 'json' && preview.json !== undefined ? jsonTree(preview.json) : null), [mode, preview.json])
  const bytes = mode === 'hex' ? (preview.binary ?? utf8Bytes(wholeText)) : null
  const rows = bytes === null ? [] : hexDump(bytes, { maxRows: HEX_ROWS_SHOWN })
  const lines = shown === null ? [] : shown.text.split('\n')

  const renderNode = (node: JsonNode, depth: number): ReactNode => {
    const open = expanded.has(node.path)
    const branch = node.children.length > 0
    return (
      <div key={node.path} style={{ whiteSpace: 'nowrap' }} data-dc-json-node={node.path} data-dc-json-type={node.type}>
        <span style={{ display: 'inline-block', width: 14 + depth * 14 }} aria-hidden="true" />
        {branch ? (
          <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px' }} aria-expanded={open} aria-label={open ? t('value.collapse') : t('value.expand')}
            onClick={() => { setExpanded((current) => { const next = new Set(current); if (open) next.delete(node.path); else next.add(node.path); return next }) }}>
            {open ? '▾' : '▸'}
          </button>
        ) : <span style={{ display: 'inline-block', width: 24 }} aria-hidden="true" />}
        <span className="dc-mono">{node.label === '$' ? '$' : node.label}</span>
        {node.value !== undefined && <span className="dc-mono" style={{ marginLeft: 6, color: 'var(--dsw-alias-label-secondary)' }}>{node.value}</span>}
        <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px', opacity: 0.6 }} title={t('value.copyPath')} aria-label={t('value.copyPath')}
          data-dc-json-copy-path={node.path} onClick={() => { void copyPath(node.path) }}>{'{ }'}</button>
        {branch && open && <div style={{ marginLeft: 0 }}>{node.children.map((child) => renderNode(child, depth + 1))}</div>}
      </div>
    )
  }

  return (
    <Modal title={t(editing ? 'value.editTitle' : 'value.viewTitle', { column })} onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-dc-value-viewer="" data-dc-value-mode={mode}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="dc-mono" style={{ fontWeight: 600 }}>{column}</span>
          {type !== undefined && type !== '' && <span className="dc-muted">{type}</span>}
          <span className="dc-muted" data-dc-value-size="">{t('value.size', { chars: preview.chars, bytes: preview.bytes })}</span>
          {value === null && <span className="dc-muted">NULL</span>}
          <span style={{ flex: 1 }} />
          <div role="radiogroup" aria-label={t('value.mode')} style={{ display: 'flex', gap: 2 }}>
            {MODES.filter((candidate) => candidate !== 'image' || preview.image !== null).map((candidate) => (
              <button key={candidate} type="button" role="radio" aria-checked={mode === candidate} className={cx('dc-btn dc-btn-ghost', mode === candidate && 'dc-tab-active')}
                style={{ padding: '0 8px' }} data-dc-value-mode-button={candidate}
                onClick={() => { setMode(candidate); setText(editTextOf(candidate, current)) }}>{t(`value.mode.${candidate}`)}</button>
            ))}
          </div>
        </div>

        {(editing ? mode === 'text' || mode === 'json' || mode === 'hex' : false) ? (
          <textarea
            data-dc-modal-autofocus="" className="dc-input dc-mono dc-value-editor" spellCheck={false} value={text} aria-label={t('value.editorLabel', { column })}
            aria-invalid={invalid || undefined} onChange={(event) => setText(event.target.value)} onKeyDown={textKeyDown}
            style={{ width: '100%', boxSizing: 'border-box', minHeight: 160, maxHeight: '60vh', fontFamily: 'var(--ds-font-family-code)', fontSize: 'calc(var(--dsh-terminal-font-size, 13px) - 1px)', whiteSpace: mode === 'hex' ? 'pre' : 'pre-wrap' }}
            data-dc-value-editor={mode}
          />
        ) : null}
        {editing && invalid && <div className="dc-error" role="alert" data-dc-value-invalid="">{t(`value.invalid.${(parsed as { error: string }).error}`)}</div>}

        {!editing && mode === 'text' && (
          <>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <label className="dc-muted"><input type="checkbox" checked={wrap} onChange={(event) => { setWrap(event.currentTarget.checked) }} data-dc-value-wrap="" /> {t('value.wrap')}</label>
              {shown?.clipped && <span className="dc-error" data-dc-value-clipped="">{t('value.clipped', { shown: shown.text.length, total: wholeText.length })}</span>}
            </div>
            <div className="dc-box" style={{ maxHeight: '60vh', overflow: 'auto' }}>
              {lines.length > 1 || wholeText.includes('\n') ? (
                <table className="dc-table dc-mono" style={{ width: '100%' }} data-dc-value-lines="">
                  <tbody>{lines.map((line, index) => (
                    <tr key={index}><td className="dc-td dc-muted" style={{ textAlign: 'right', width: 1, padding: '0 6px', position: 'sticky', left: 0, background: 'var(--dsw-alias-bg-base)' }}>{index + 1}</td><td className="dc-td" style={{ whiteSpace: wrap ? 'pre-wrap' : 'pre', padding: '0 6px' }}>{line === '' ? ' ' : line}</td></tr>
                  ))}</tbody>
                </table>
              ) : <pre className="dc-pre" style={{ margin: 0, padding: '4px 8px', whiteSpace: wrap ? 'pre-wrap' : 'pre' }}>{shown?.text === '' ? ' ' : shown?.text}</pre>}
            </div>
          </>
        )}

        {!editing && mode === 'json' && tree !== null && tree.root !== null && (
          <>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span className="dc-muted">{t('value.jsonHint')}</span>
              {tree.truncated && <span className="dc-error" data-dc-json-truncated="">{t('value.jsonTruncated')}</span>}
            </div>
            <div className="dc-box" style={{ maxHeight: '60vh', overflow: 'auto', padding: '2px 4px' }} data-dc-json-tree="">
              {renderNode(tree.root, 0)}
            </div>
            <details data-dc-json-raw=""><summary className="dc-muted">{t('value.jsonRaw')}</summary><pre className="dc-pre" style={{ margin: 0, padding: '4px 8px' }}>{prettyJson(preview.json)}</pre></details>
          </>
        )}
        {!editing && mode === 'json' && (tree === null || tree.root === null) && <div className="dc-muted">{t('value.notJson')}</div>}

        {!editing && mode === 'hex' && bytes !== null && (
          <>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span className="dc-muted">{t('value.hexHint', { n: bytes.length })}</span>
              {bytes.length > HEX_ROWS_SHOWN * 16 && <span className="dc-error" data-dc-hex-clipped="">{t('value.hexClipped', { n: HEX_ROWS_SHOWN * 16 })}</span>}
            </div>
            <div className="dc-box" style={{ maxHeight: '60vh', overflow: 'auto' }} data-dc-hex-dump="">
              <table className="dc-table dc-mono" style={{ width: '100%' }}>
                <thead><tr><th className="dc-th">{t('value.offset')}</th><th className="dc-th">{t('value.bytes')}</th><th className="dc-th">ASCII</th></tr></thead>
                <tbody>{rows.map((row) => (<tr key={row.offset}><td className="dc-td dc-muted">{row.offset}</td><td className="dc-td" style={{ whiteSpace: 'pre' }}>{row.hex}</td><td className="dc-td" style={{ whiteSpace: 'pre' }}>{row.ascii}</td></tr>))}</tbody>
              </table>
            </div>
          </>
        )}

        {!editing && mode === 'image' && preview.image !== null && imageUrl.current !== null && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }} data-dc-value-image="">
            <span className="dc-muted">{preview.image.mime}{preview.image.width !== undefined ? ` · ${preview.image.width} × ${preview.image.height}` : ''}</span>
            <img src={imageUrl.current} alt={t('value.imageAlt', { column })} style={{ maxWidth: '100%', maxHeight: '50vh', border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} />
          </div>
        )}

        {notice !== null && <div className="dc-ok" role="status" data-dc-value-notice="">{notice}</div>}

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
          <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { void copy('value') }} data-dc-value-copy="">{t('value.copy')}</button>
          <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { void copy('json') }} data-dc-value-copy-json="">{t('value.copyJson')}</button>
          <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { void copy('hex') }} data-dc-value-copy-hex="">{t('value.copyHex')}</button>
          <span style={{ flex: 1 }} />
          <button type="button" className="dc-btn" onClick={onClose} data-dc-value-cancel="">{t(editing ? 'connections.cancel' : 'connections.close')}</button>
          {editing && (
            <button type="button" className="dc-btn dc-btn-primary" onClick={save} disabled={invalid || !changed} data-dc-value-save="">{t('connections.save')}</button>
          )}
        </div>
      </div>
    </Modal>
  )
}
