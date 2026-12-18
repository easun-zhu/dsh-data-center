/**
 * The editing grid of a table's detail (design §4 表详情 → 数据, D17): the first rows as the Host
 * returned them, cells edited in place (double-click), rows marked for deletion (click the row marker)
 * or inserted, then 「预览更改」 asks the Host for the parameterized statements and 「应用」 runs exactly
 * those in one transaction. Nothing here composes SQL: the Host refuses what it will not run and the
 * grid says why (no stable key, a unique key to confirm first, a read-only connection, a conflict).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { EditValue, TableDescription, TableRef } from '../../shared/index.ts'
import { cellText, changedRowCount, EDIT_ROWS, errorText, isCellEditable, parseCellInput, tableKey, useStore, type TableEditSession } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'

const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
const th = { position: 'sticky', top: 0, zIndex: 1, background: 'var(--dsw-alias-bg-base)', textAlign: 'left', padding: '0 10px', height: 28, borderBottom: '1px solid var(--dsw-alias-border-l3)', whiteSpace: 'nowrap', fontWeight: 600, fontFamily: MONO, boxSizing: 'border-box', overflow: 'hidden', textOverflow: 'ellipsis' } as const
const td = { padding: '0 10px', height: 28, whiteSpace: 'pre', fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis', borderBottom: '1px solid var(--dsw-alias-border-l1)', boxSizing: 'border-box', maxWidth: 360 } as const
const CHANGED = { background: 'var(--dsw-alias-interactive-bg-active)' } as const

interface Editor { readonly row: number; readonly column: string; readonly text: string; readonly invalid: boolean }

export function TableDataView(props: {
  readonly t: Translate
  readonly connectionId: string
  readonly database: string
  readonly schema?: string
  readonly table: string
  readonly description: TableDescription
}): ReactNode {
  const { t, connectionId, database, schema, table, description } = props
  const workbench = useWorkbench()
  const sessions = useStore(workbench.tableEdit)
  const ref = useMemo<TableRef>(() => ({ database, ...(schema === undefined ? {} : { schema }), table }), [database, schema, table])
  const key = tableKey(ref)
  const session = sessions[key]
  const [editor, setEditor] = useState<Editor | null>(null)
  const [showPreview, setShowPreview] = useState(false)

  useEffect(() => { void workbench.tableEdit.open(connectionId, ref, description) }, [connectionId, key])
  useEffect(() => { if (session?.preview != null) setShowPreview(true) }, [session?.preview])

  if (session === undefined) return <div style={{ ...ui.muted, padding: 10 }}>{t('connections.loading')}</div>
  return (
    <EditGrid t={t} session={session} editor={editor} setEditor={setEditor} showPreview={showPreview} setShowPreview={setShowPreview}
      open={() => { void workbench.tableEdit.open(connectionId, ref, description) }}
      onCell={(row, column, value) => workbench.tableEdit.setCell(key, row, column, value)}
      onDelete={(row, deleted) => workbench.tableEdit.markDeleted(key, row, deleted)}
      onInsert={() => workbench.tableEdit.insertRow(key)}
      onDiscard={() => workbench.tableEdit.discard(key)}
      onConfirm={(columns) => workbench.tableEdit.confirmKey(key, columns)}
      onPreview={() => { void workbench.tableEdit.preview(key) }}
      onClearPreview={() => workbench.tableEdit.clearPreview(key)}
      onApply={() => { void workbench.tableEdit.apply(key) }} />
  )
}

function EditGrid(props: {
  readonly t: Translate
  readonly session: TableEditSession
  readonly editor: Editor | null
  readonly setEditor: (next: Editor | null) => void
  readonly showPreview: boolean
  readonly setShowPreview: (next: boolean) => void
  readonly open: () => void
  readonly onCell: (row: number, column: string, value: EditValue) => void
  readonly onDelete: (row: number, deleted: boolean) => void
  readonly onInsert: () => void
  readonly onDiscard: () => void
  readonly onConfirm: (columns: readonly string[]) => void
  readonly onPreview: () => void
  readonly onClearPreview: () => void
  readonly onApply: () => void
}): ReactNode {
  const { t, session } = props
  const editable = session.locator.kind === 'primary-key' || session.locator.kind === 'confirmed-unique'
  const changed = changedRowCount(session)
  const busy = session.status !== 'ready'
  const columns = session.columns.map((column) => column.name)
  const changedCells = new Set<string>()
  session.rows.forEach((row, index) => {
    const original = session.originals[index]
    if (original === null || session.deleted[index] === true) return
    for (const name of Object.keys(row)) if (original[name] !== row[name]) changedCells.add(`${index}\u0000${name}`)
  })
  const disabled = (off: boolean) => (off ? ui.buttonDisabled : {})

  const commit = (editor: Editor, move: 'close' | 'next'): void => {
    const current = session.rows[editor.row]?.[editor.column] ?? null
    const parsed = parseCellInput(editor.text, current)
    if (!parsed.ok) { props.setEditor({ ...editor, invalid: true }); return }
    if (parsed.value !== current) props.onCell(editor.row, editor.column, parsed.value)
    if (move === 'next') {
      const next = columns.slice(columns.indexOf(editor.column) + 1).find((name) => isCellEditable(session, editor.row, name))
      props.setEditor(next === undefined ? null : { row: editor.row, column: next, text: cellText(session.rows[editor.row]?.[next] ?? null), invalid: false })
      return
    }
    props.setEditor(null)
  }

  const errorLine = (code: string, message: string): string => {
    switch (code) {
      case 'database/edit-conflict': return t('edit.conflict')
      case 'database/edit-stale': return t('edit.stale')
      case 'database/policy-denied': return t('edit.readOnly.connection')
      case 'database/table-not-editable': return session.locator.kind === 'unconfirmed' ? t('edit.keyRequired') : t('edit.readOnly.noKey')
      default: return message
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-dc-table-edit="" data-dc-edit-status={session.status} data-dc-edit-changed={changed}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1)', flex: 'none', flexWrap: 'wrap' }}>
        <button type="button" style={{ ...ui.button, ...disabled(!editable || busy) }} disabled={!editable || busy} onClick={props.onInsert} data-dc-edit-insert="">{t('edit.insertRow')}</button>
        <button type="button" style={{ ...ui.button, ...disabled(changed === 0 || busy) }} disabled={changed === 0 || busy} onClick={props.onDiscard} data-dc-edit-discard="">{t('edit.discard')}</button>
        <span style={{ width: 1, height: 16, background: 'var(--dsw-alias-border-l3)' }} />
        <button type="button" style={{ ...ui.button, ...disabled(!editable || changed === 0 || busy) }} disabled={!editable || changed === 0 || busy} onClick={props.onPreview} data-dc-edit-preview="">{t('edit.preview')}</button>
        <button type="button" style={{ ...ui.buttonPrimary, ...disabled(session.preview === null || busy) }} disabled={session.preview === null || busy} onClick={props.onApply} data-dc-edit-apply="">{t('edit.apply')}</button>
        <button type="button" style={{ ...ui.buttonGhost, ...disabled(changed > 0 || busy) }} disabled={changed > 0 || busy} onClick={props.open} title={t('connections.refresh')} data-dc-edit-reload="">⟳</button>
        <span style={{ ...ui.muted, flex: 1, textAlign: 'right' }} data-dc-edit-status-line="">
          {session.status === 'loading' ? t('connections.loading') : session.status === 'previewing' ? t('edit.previewing') : session.status === 'applying' ? t('edit.applying') : t('edit.rows', { n: session.rows.length })}
          {session.truncated && session.status === 'ready' ? ` · ${t('edit.truncated', { n: EDIT_ROWS })}` : ''}
          {changed > 0 ? ` · ${t('edit.changes', { n: changed })}` : ''}
          {session.applied !== null ? ` · ${t('edit.applied', { n: session.applied.length })}` : ''}
        </span>
      </div>
      {!editable && (
        <div style={{ ...ui.muted, padding: '6px 10px', flex: 'none' }} data-dc-edit-readonly="">
          {session.locator.kind === 'unconfirmed'
            ? (
              <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {t('edit.confirmKey')}
                {session.locator.candidates.map((candidate) => (
                  <button key={candidate.join(',')} type="button" style={{ ...ui.button, ...disabled(busy) }} disabled={busy} onClick={() => props.onConfirm(candidate)} data-dc-edit-confirm-key={candidate.join(',')}>{t('edit.useKey', { key: candidate.join(', ') })}</button>
                ))}
              </span>
            )
            : t(session.locator.kind === 'none' ? 'edit.readOnly.noKey' : 'edit.readOnly.view')}
        </div>
      )}
      {session.locator.kind === 'confirmed-unique' && <div style={{ ...ui.muted, padding: '2px 10px', flex: 'none' }}>{t('edit.keyInUse', { key: session.locator.columns.join(', ') })}</div>}
      {session.error !== null && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px', flex: 'none', ...ui.error }} data-dc-edit-error={session.error.code}>
          <span>{errorLine(session.error.code, errorText(session.error))}</span>
          {session.error.code === 'database/edit-conflict' && <button type="button" style={ui.buttonGhost} onClick={props.onDiscard}>{t('edit.discard')}</button>}
        </div>
      )}
      {props.showPreview && session.preview !== null && (
        <div style={{ padding: '6px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1)', flex: 'none', display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflow: 'auto', background: 'var(--dsw-alias-interactive-bg-hover)' }} data-dc-edit-preview-panel="">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>{t('edit.previewTitle', { n: session.preview.statements.length })}</span>
            <button type="button" style={{ ...ui.buttonPrimary, ...disabled(busy) }} disabled={busy} onClick={props.onApply} data-dc-edit-apply-preview="">{t('edit.apply')}</button>
            <button type="button" style={{ ...ui.button, ...disabled(busy) }} disabled={busy} onClick={() => { props.onClearPreview(); props.setShowPreview(false) }}>{t('edit.cancel')}</button>
          </div>
          {session.preview.statements.map((statement, index) => (
            <div key={index} style={{ display: 'flex', flexDirection: 'column', gap: 2 }} data-dc-edit-statement={statement.operation}>
              <span style={ui.muted}>{index + 1}. {t(`edit.op.${statement.operation}`)}</span>
              <code style={{ ...ui.monospace, fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{statement.sql}</code>
              <span style={ui.muted}>{t('edit.params')}: {statement.params.map((param) => cellText(param)).join(' · ')}</span>
            </div>
          ))}
        </div>
      )}
      <div style={ui.scroll} data-dc-edit-grid="">
        {session.rows.length === 0 && session.status !== 'loading'
          ? <div style={{ ...ui.muted, padding: 10 }}>{t('edit.empty')}</div>
          : (
            <table style={{ borderCollapse: 'separate', borderSpacing: 0, fontSize: 12 }}>
              <thead>
                <tr>
                  <th style={{ ...th, color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 }} title={t('edit.markerHint')}>{t('edit.marker')}</th>
                  {session.columns.map((column, index) => {
                    const meta = session.meta.find((candidate) => candidate.name === column.name)
                    const locked = !editable || meta?.generated === true || session.locator.columns.includes(column.name)
                    return (
                      <th key={`${column.name}-${index}`} style={{ ...th, ...(locked ? { color: 'var(--dsw-alias-label-tertiary)' } : {}) }} title={locked ? t('edit.keyLocked') : column.type} data-dc-column={column.name}>
                        {column.name}{locked && <span style={{ fontWeight: 400, marginLeft: 4 }}>🔒</span>}
                        {column.type !== undefined && <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400, marginLeft: 6 }}>{column.type}</span>}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {session.rows.map((row, rowIndex) => {
                  const inserted = session.originals[rowIndex] === null
                  const deleted = session.deleted[rowIndex] === true
                  return (
                    <tr key={rowIndex} style={deleted ? { opacity: 0.55, textDecoration: 'line-through' } : {}} data-dc-row={rowIndex} data-dc-inserted={inserted ? '' : undefined} data-dc-deleted={deleted ? '' : undefined}>
                      <th style={{ ...th, position: 'static', textAlign: 'center', fontWeight: 400, cursor: editable && !busy ? 'pointer' : 'default', color: deleted ? 'var(--dsw-alias-state-error-primary)' : inserted ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)' }}
                        title={editable ? t(deleted ? 'edit.unmarkDelete' : 'edit.markDelete') : undefined} data-dc-edit-marker=""
                        onClick={() => { if (editable && !busy) props.onDelete(rowIndex, !deleted) }}>
                        {deleted ? '✕' : inserted ? '+' : rowIndex + 1}
                      </th>
                      {columns.map((name, cellIndex) => {
                        const value = row[name] ?? null
                        const text = cellText(value)
                        const changedHere = changedCells.has(`${rowIndex}\u0000${name}`)
                        const canEdit = editable && isCellEditable(session, rowIndex, name) && !busy
                        const active = props.editor !== null && props.editor.row === rowIndex && props.editor.column === name ? props.editor : null
                        return (
                          <td key={cellIndex} style={{ ...td, ...(changedHere ? CHANGED : {}), ...(value === null ? { color: 'var(--dsw-alias-label-tertiary)' } : {}), ...(canEdit ? { cursor: 'text' } : {}), ...(active !== null ? { padding: 0 } : {}) }}
                            title={active === null ? (canEdit ? text : `${text}\n${t('edit.cellLocked')}`) : undefined}
                            data-dc-null={value === null ? '' : undefined} data-dc-changed={changedHere ? '' : undefined}
                            onDoubleClick={() => { if (canEdit) props.setEditor({ row: rowIndex, column: name, text, invalid: false }) }}>
                            {active === null ? text : (
                              <input autoFocus value={active.text} data-dc-edit-cell-input="" title={active.invalid ? t('edit.badValue') : undefined}
                                style={{ ...ui.input, height: 26, padding: '0 6px', fontFamily: MONO, fontSize: 12, borderRadius: 0, ...(active.invalid ? { borderColor: 'var(--dsw-alias-state-error-primary)' } : {}) }}
                                onChange={(event) => props.setEditor({ ...active, text: event.target.value })}
                                onBlur={() => { if (active.invalid) props.setEditor(null); else commit(active, 'close') }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') { event.preventDefault(); commit(active, 'close') }
                                  else if (event.key === 'Escape') { event.preventDefault(); props.setEditor(null) }
                                  else if (event.key === 'Tab') { event.preventDefault(); commit(active, event.shiftKey ? 'close' : 'next') }
                                }} />
                            )}
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
      </div>
      <div style={{ ...ui.muted, padding: '2px 10px', flex: 'none' }}>{t('edit.cellHint')}</div>
    </div>
  )
}
