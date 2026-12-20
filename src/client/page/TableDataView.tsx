/**
 * The editing grid of a table's detail (design §4 表详情 → 数据, D17): the first rows as the Host
 * returned them, cells edited in place (double-click), rows marked for deletion (click the row marker)
 * or inserted, then 「预览更改」 asks the Host for the parameterized statements and 「应用」 runs exactly
 * those in one transaction. Nothing here composes SQL: the Host refuses what it will not run and the
 * grid says why (no stable key, a unique key to confirm first, a read-only connection, a conflict).
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { EditValue, TableDescription, TableRef } from '../../shared/index.ts'
import { cellText, changedRowCount, EDIT_ROWS, errorText, isCellEditable, parseCellInput, tableKey, useStore, type TableEditSession } from '../stores/index.ts'
import { ui, ValueViewer, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'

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

  if (session === undefined) return <div className="dc-muted" style={{ padding: 10 }}>{t('connections.loading')}</div>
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
  /** Display-only quick filter over the loaded rows (M4 round 3, D25): hidden rows stay in the edit set. */
  const [quickFilter, setQuickFilter] = useState('')
  const needle = quickFilter.trim().toLowerCase()
  const matchesQuickFilter = (row: Readonly<Record<string, unknown>>): boolean => needle === '' || Object.values(row).some((cell) => (cell === null ? 'null' : String(cell)).toLowerCase().includes(needle))
  const shownRows = needle === '' ? session.rows.length : session.rows.filter((row) => matchesQuickFilter(row)).length
  const busy = session.status !== 'ready'
  const columns = session.columns.map((column) => column.name)
  const changedCells = new Set<string>()
  session.rows.forEach((row, index) => {
    const original = session.originals[index]
    if (original === null || session.deleted[index] === true) return
    for (const name of Object.keys(row)) if (original[name] !== row[name]) changedCells.add(`${index}\u0000${name}`)
  })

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
  /** The multi-line value editor (M4 round 7, D26) on one cell; it saves through `onCell` like the inline input. */
  const [valueEdit, setValueEdit] = useState<{ readonly row: number; readonly column: string } | null>(null)
  const valueEditMeta = valueEdit === null ? undefined : session.meta.find((column) => column.name === valueEdit.column)
  const valueEditValue = valueEdit === null ? undefined : session.rows[valueEdit.row]?.[valueEdit.column] ?? null
  const openValueEdit = (row: number, column: string): void => {
    if (!editable || busy || !isCellEditable(session, row, column)) return
    props.setEditor(null)
    setValueEdit({ row, column })
  }
  /** The roving tab stop among editable cells (review P0-2): the first editable cell until the user moves. */
  const [focusCell, setFocusCell] = useState<string | null>(null)
  const firstEditableKey = (() => {
    for (let row = 0; row < session.rows.length; row += 1) {
      const column = columns.find((name) => isCellEditable(session, row, name))
      if (column !== undefined) return `${row}:${columns.indexOf(column)}`
    }
    return ''
  })()
  const gridRoot = useRef<HTMLDivElement>(null)
  const focusCellDom = (key: string): void => {
    requestAnimationFrame(() => { gridRoot.current?.querySelector<HTMLElement>(`[data-dc-edit-key="${key}"]`)?.focus() })
  }
  /** The editable cells (`data-dc-edit-key` sits only on editable cells), in DOM order. */
  const editableStops = (): HTMLElement[] => [...(gridRoot.current?.querySelectorAll<HTMLElement>('[data-dc-edit-key]') ?? [])]
  /** The editable cell `step` stops away in DOM order (row-major), or undefined past the ends. */
  const neighbourCell = (key: string, step: number): string | undefined => {
    const stops = editableStops()
    return stops[stops.findIndex((element) => element.dataset.dcEditKey === key) + step]?.dataset.dcEditKey
  }
  const cellKeyDown = (event: KeyboardEvent<HTMLElement>, key: string, row: number, column: string, text: string): void => {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); props.setEditor({ row, column, text, invalid: false }); return }
    if (event.key === 'Delete') { event.preventDefault(); props.onDelete(row, !(session.deleted[row] === true)); return }
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const stops = editableStops()
    const index = stops.findIndex((element) => element.dataset.dcEditKey === key)
    // Left / Right: the previous / next editable cell of the row; Up / Down: the same column in the nearest row that has one.
    const target = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
      ? stops[index + step]
      : (step > 0 ? stops.slice(index + 1) : stops.slice(0, index).reverse()).find((element) => (element.dataset.dcEditKey ?? '').endsWith(`:${key.split(':')[1]}`))
    if (target === undefined || target.dataset.dcEditKey === undefined) return
    setFocusCell(target.dataset.dcEditKey)
    target.focus()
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
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', flex: 'none', flexWrap: 'wrap' }}>
        <button type="button" className="dc-btn" disabled={!editable || busy} onClick={props.onInsert} data-dc-edit-insert="">{t('edit.insertRow')}</button>
        <button type="button" className="dc-btn" disabled={changed === 0 || busy} onClick={props.onDiscard} data-dc-edit-discard="">{t('edit.discard')}</button>
        <span style={{ width: 1, height: 16, background: 'var(--dsw-alias-border-l3)' }} />
        <button type="button" className="dc-btn" disabled={!editable || changed === 0 || busy} onClick={props.onPreview} data-dc-edit-preview="">{t('edit.preview')}</button>
        <button type="button" className="dc-btn dc-btn-primary" disabled={session.preview === null || busy} onClick={props.onApply} data-dc-edit-apply="">{t('edit.apply')}</button>
        <button type="button" className="dc-btn dc-btn-ghost" disabled={changed > 0 || busy} onClick={props.open} title={t('connections.refresh')} aria-label={t('connections.refresh')} data-dc-edit-reload="">⟳</button>
        <input className="dc-input dc-mono" style={{ width: 180, marginLeft: 'auto' }} value={quickFilter} placeholder={t('edit.quickFilter')} onChange={(event) => { setQuickFilter(event.target.value) }} data-dc-edit-filter="" />
        <span className="dc-muted" role="status" style={{ flex: 1, textAlign: 'right' }} data-dc-edit-status-line="">
          {session.status === 'loading' ? t('connections.loading') : session.status === 'previewing' ? t('edit.previewing') : session.status === 'applying' ? t('edit.applying') : t('edit.rows', { n: session.rows.length })}
          {session.truncated && session.status === 'ready' ? ` · ${t('edit.truncated', { n: EDIT_ROWS })}` : ''}
          {changed > 0 ? ` · ${t('edit.changes', { n: changed })}` : ''}
          {needle !== '' ? ` · ${t('grid.shown', { shown: shownRows, total: session.rows.length })}` : ''}
          {session.applied !== null ? ` · ${t('edit.applied', { n: session.applied.length })}` : ''}
        </span>
      </div>
      {!editable && (
        <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }} data-dc-edit-readonly="">
          {session.locator.kind === 'unconfirmed'
            ? (
              <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {t('edit.confirmKey')}
                {session.locator.candidates.map((candidate) => (
                  <button key={candidate.join(',')} type="button" className="dc-btn" disabled={busy} onClick={() => props.onConfirm(candidate)} data-dc-edit-confirm-key={candidate.join(',')}>{t('edit.useKey', { key: candidate.join(', ') })}</button>
                ))}
              </span>
            )
            : t(session.locator.kind === 'none' ? 'edit.readOnly.noKey' : 'edit.readOnly.view')}
        </div>
      )}
      {session.locator.kind === 'confirmed-unique' && <div className="dc-muted" style={{ padding: '2px 10px', flex: 'none' }}>{t('edit.keyInUse', { key: session.locator.columns.join(', ') })}</div>}
      {session.error !== null && (
        <div className="dc-error" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px', flex: 'none' }} data-dc-edit-error={session.error.code}>
          <span>{errorLine(session.error.code, errorText(session.error))}</span>
          {session.error.code === 'database/edit-conflict' && <button type="button" className="dc-btn dc-btn-ghost" onClick={props.onDiscard}>{t('edit.discard')}</button>}
        </div>
      )}
      {props.showPreview && session.preview !== null && (
        <div style={{ padding: '6px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', flex: 'none', display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflow: 'auto', background: 'var(--dsw-alias-interactive-bg-hover)' }} data-dc-edit-preview-panel="">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="dc-sm" style={{ fontWeight: 600 }}>{t('edit.previewTitle', { n: session.preview.statements.length })}</span>
            <button type="button" className="dc-btn dc-btn-primary" disabled={busy} onClick={props.onApply} data-dc-edit-apply-preview="">{t('edit.apply')}</button>
            <button type="button" className="dc-btn" disabled={busy} onClick={() => { props.onClearPreview(); props.setShowPreview(false) }}>{t('edit.cancel')}</button>
          </div>
          {session.preview.statements.map((statement, index) => (
            <div key={index} style={{ display: 'flex', flexDirection: 'column', gap: 2 }} data-dc-edit-statement={statement.operation}>
              <span className="dc-muted">{index + 1}. {t(`edit.op.${statement.operation}`)}</span>
              <code className="dc-code">{statement.sql}</code>
              <span className="dc-muted">{t('edit.params')}: {statement.params.map((param) => cellText(param)).join(' · ')}</span>
            </div>
          ))}
        </div>
      )}
      <div ref={gridRoot} style={ui.scroll} data-dc-edit-grid="">
        {session.rows.length === 0 && session.status !== 'loading'
          ? <div className="dc-muted" style={{ padding: 10 }}>{t('edit.empty')}</div>
          : (
            <table className="dc-grid-table dc-edit-grid" role="grid" aria-rowcount={session.rows.length + 1} aria-colcount={session.columns.length + 1} aria-label={t('edit.gridLabel', { table: session.ref.table })}>
              <thead>
                <tr role="row" aria-rowindex={1}>
                  <th className="dc-grid-th" role="columnheader" aria-colindex={1} style={{ color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 }} title={t('edit.markerHint')}>{t('edit.marker')}</th>
                  {session.columns.map((column, index) => {
                    const meta = session.meta.find((candidate) => candidate.name === column.name)
                    const locked = !editable || meta?.generated === true || session.locator.columns.includes(column.name)
                    return (
                      <th key={`${column.name}-${index}`} className="dc-grid-th" role="columnheader" aria-colindex={index + 2} style={{ ...(locked ? { color: 'var(--dsw-alias-label-tertiary)' } : {}) }} title={locked ? t('edit.keyLocked') : column.type} data-dc-column={column.name}>
                        {column.name}{locked && <span style={{ fontWeight: 400, marginLeft: 4 }}>🔒</span>}
                        {column.type !== undefined && <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400, marginLeft: 6 }}>{column.type}</span>}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {session.rows.map((row, rowIndex) => {
                  if (!matchesQuickFilter(row)) return null
                  const inserted = session.originals[rowIndex] === null
                  const deleted = session.deleted[rowIndex] === true
                  return (
                    <tr key={rowIndex} role="row" aria-rowindex={rowIndex + 2} style={deleted ? { opacity: 0.55, textDecoration: 'line-through' } : {}} data-dc-row={rowIndex} data-dc-inserted={inserted ? '' : undefined} data-dc-deleted={deleted ? '' : undefined}>
                      <th className="dc-grid-th" role="rowheader" aria-colindex={1} tabIndex={editable ? 0 : -1} aria-label={editable ? t(deleted ? 'edit.unmarkDelete' : 'edit.markDelete') : undefined} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (editable && !busy) props.onDelete(rowIndex, !deleted) } }} style={{ position: 'static', textAlign: 'center', fontWeight: 400, cursor: editable && !busy ? 'pointer' : 'default', color: deleted ? 'var(--dsw-alias-state-error-primary)' : inserted ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)' }}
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
                        const cellKey = `${rowIndex}:${cellIndex}`
                        return (
                          <td key={cellIndex} className="dc-grid-td" role="gridcell" aria-colindex={cellIndex + 2} style={{ ...(changedHere ? CHANGED : {}), ...(value === null ? { color: 'var(--dsw-alias-label-tertiary)' } : {}), ...(canEdit ? { cursor: 'text' } : {}), ...(active !== null ? { padding: 0 } : {}) }}
                            title={active === null ? (canEdit ? `${text}\n${t('edit.cellEditHint')}` : `${text}\n${t('edit.cellLocked')}`) : undefined}
                            data-dc-null={value === null ? '' : undefined} data-dc-changed={changedHere ? '' : undefined} data-dc-edit-cell={cellIndex} data-dc-edit-key={cellKey}
                            tabIndex={canEdit && (focusCell === null ? firstEditableKey === cellKey : focusCell === cellKey) ? 0 : -1}
                            onFocus={() => { if (canEdit) setFocusCell(cellKey) }}
                            onKeyDown={(event) => { if (canEdit) cellKeyDown(event, cellKey, rowIndex, name, text) }}
                            onDoubleClick={() => { if (canEdit) props.setEditor({ row: rowIndex, column: name, text, invalid: false }) }}
                            onContextMenu={(event) => { if (canEdit) { event.preventDefault(); openValueEdit(rowIndex, name) } }}>
                            {active === null ? text : (
                              <input autoFocus value={active.text} data-dc-edit-cell-input="" title={active.invalid ? t('edit.badValue') : t('edit.cellEditHint')}
                                className="dc-input dc-grid-input" aria-invalid={active.invalid || undefined} aria-label={t('edit.cellInput', { column: name, row: rowIndex + 1 })}
                                onChange={(event) => props.setEditor({ ...active, text: event.target.value })}
                                onBlur={() => { if (active.invalid) props.setEditor(null); else commit(active, 'close') }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); commit(active, 'close'); openValueEdit(rowIndex, name) }
                                  else if (event.key === 'Enter') { event.preventDefault(); commit(active, 'close'); focusCellDom(cellKey) }
                                  else if (event.key === 'Escape') { event.preventDefault(); props.setEditor(null); focusCellDom(cellKey) }
                                  else if (event.key === 'Tab') {
                                    // Tab walks the editable cells of the row (M3); at either edge it closes the editor and leaves the cell
                                    // as the stop, so the next Tab leaves the grid the way it came in (review P0-2).
                                    event.preventDefault()
                                    commit(active, event.shiftKey ? 'close' : 'next')
                                    const target = event.shiftKey ? neighbourCell(cellKey, -1) : neighbourCell(cellKey, 1)
                                    focusCellDom(target ?? cellKey)
                                  }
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
      <div className="dc-muted" style={{ padding: '2px 10px', flex: 'none' }}>{t('edit.cellHint')}</div>
      {valueEdit !== null && (
        <ValueViewer t={t} column={valueEdit.column} type={valueEditMeta?.type} value={valueEditValue}
          onSave={(next) => { props.onCell(valueEdit.row, valueEdit.column, next) }} onClose={() => setValueEdit(null)} />
      )}
    </div>
  )
}
