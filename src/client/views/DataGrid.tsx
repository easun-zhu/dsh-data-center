/**
 * Data grid (design §4 结果 tabs → 虚拟滚动网格; M4 round 3, D25): the table itself is virtualised in
 * client/grid; this view owns the tab's grid view — sort keys, filters, hidden columns, widths — applies it
 * to the fetched rows (`applyView`: the server's rows rearranged, never re-queried) and adds the grid
 * toolbar, the filter bar and editor, the column list, the truncation notice, the empty state and the
 * footer (row count, truncation, paging). The right-click menus' actions run through grid/menu-bridge.
 */
import { useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from 'react'
import type { Engine, ResultColumn, ResultRow } from '../../shared/index.ts'
import { exportRows, toCsv, toJson, toMarkdown, toTsv } from '../exporters/index.ts'
import {
  applyView, bindGridMenu, columnWidths, DEFAULT_GRID_FONT_SIZE, directionOf, EMPTY_VIEW, gridCellTarget, gridColumnTarget, gridRowTarget, isCustomized, isNumericColumn,
  NUMBER_OPERATORS, removeFilter, setHidden, setFilter, setSort, setWidth, TEXT_OPERATORS, toggleSort, VALUELESS_OPERATORS,
  type CopyFormat, type FilterOperator, type FilterRule, type GridView, type GridColumn,
} from '../grid/index.ts'
import { cx } from './styles.ts'
import { Modal } from './Modal.tsx'
import { ValueViewer } from './ValueViewer.tsx'
import { VirtualTable } from './VirtualTable.tsx'
import type { ResultViewProps } from './registry.ts'

function cellText(value: unknown): string {
  if (value === null) return 'NULL'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

interface EditingFilter {
  readonly column: string
  readonly op: FilterOperator
  readonly value: string
}

const defaultOperatorOf = (column: ResultColumn | undefined): FilterOperator => (column !== undefined && isNumericColumn(column) ? 'eq' : 'contains')

function textOf(format: Exclude<CopyFormat, 'insert'>, columns: readonly ResultColumn[], rows: readonly ResultRow[]): string {
  switch (format) {
    case 'tsv': return toTsv(columns, rows)
    case 'csv': return toCsv(columns, rows)
    case 'json': return toJson(columns, rows)
    default: return toMarkdown(columns, rows)
  }
}

export function DataGrid({ tab, run, t, workbench, contextMenu, onViewValue }: ResultViewProps): ReactNode {
  const results = workbench.results
  const view = tab.view ?? EMPTY_VIEW
  const applied = useMemo(() => applyView(tab.columns, tab.rows, view), [tab.columns, tab.rows, view])
  const [editing, setEditing] = useState<EditingFilter | null>(null)
  const [showColumns, setShowColumns] = useState(false)
  /** The row an INSERT copy waits a table name for; null while no dialog is open. */
  const [insertFor, setInsertFor] = useState<number | null>(null)
  const [tableName, setTableName] = useState('')
  const [notice, setNotice] = useState<{ readonly text: string; readonly error: boolean } | null>(null)
  /** The cell the value viewer shows (M4 round 7, D26): the row's index in the tab's rows and the column's name. */
  const [viewing, setViewing] = useState<{ readonly row: number; readonly column: string } | null>(null)
  /** 「查看全部」 in flight (M4 round 14): its controller stops the asking; the source stays usable. */
  const [fetchingAll, setFetchingAll] = useState<AbortController | null>(null)

  const latest = useRef({ tab, view, applied })
  latest.current = { tab, view, applied }

  const update = (change: (current: GridView) => GridView): void => { results.setView(tab.key, change) }
  /** Sorting or filtering a paged tab first pulls the rest of what the Host holds, so the view covers the fetched rows. */
  const updateOrdering = (change: (current: GridView) => GridView): void => {
    if (latest.current.tab.nextCursor !== null) void results.drain(tab.key).catch(() => undefined)
    update(change)
  }

  const engine = (): Engine => workbench.connections.getSnapshot().items.find((item) => item.id === run?.connectionId)?.engine ?? 'mysql'

  const copyText = async (text: string): Promise<void> => {
    try {
      if (navigator.clipboard === undefined) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(text)
      setNotice({ text: t('grid.copied'), error: false })
    } catch (error) {
      setNotice({ text: t('grid.copyFailed', { message: error instanceof Error ? error.message : String(error) }), error: true })
    }
  }

  const visibleColumnsOf = (): readonly ResultColumn[] => latest.current.applied.columnIndexes.map((index) => latest.current.tab.columns[index]!)

  const copyColumn = async (column: string, format: 'tsv' | 'csv' | 'json'): Promise<void> => {
    const index = latest.current.tab.columns.findIndex((candidate) => candidate.name === column)
    if (index < 0) return
    const definition = latest.current.tab.columns[index]!
    await copyText(textOf(format, [definition], latest.current.applied.rows.map((row) => [row[index] ?? null])))
  }

  /** Copies one row as the grid shows it (visible columns, view order); INSERT asks for the table first. */
  const copyRow = async (rowIndex: number, format: CopyFormat): Promise<void> => {
    const row = latest.current.tab.rows[rowIndex]
    if (row === undefined) return
    if (format === 'insert') { setInsertFor(rowIndex); setTableName(''); return }
    const columns = visibleColumnsOf()
    await copyText(textOf(format, columns, [latest.current.applied.columnIndexes.map((index) => row[index] ?? null)]))
  }

  const autofitWidth = (column: string): number => {
    const index = latest.current.tab.columns.findIndex((candidate) => candidate.name === column)
    if (index < 0) return 120
    return columnWidths([latest.current.tab.columns[index]!], latest.current.tab.rows.map((row) => [row[index] ?? null]), cellText, '', DEFAULT_GRID_FONT_SIZE)[1]!
  }

  /** One row as INSERT statements for a table just confirmed in the dialog (visible columns, the connection's engine). */
  const insertTextOf = (rowIndex: number, table: string): string => {
    const row = latest.current.tab.rows[rowIndex]
    if (row === undefined) return ''
    return exportRows('insert', visibleColumnsOf(), [latest.current.applied.columnIndexes.map((index) => row[index] ?? null)], { engine: engine(), table }).text
  }

  useEffect(() => bindGridMenu(tab.key, {
    sortDirection: (column) => directionOf(latest.current.view, column),
    isHidden: (column) => latest.current.view.hidden.includes(column),
    sort: (column, direction) => updateOrdering((current) => setSort(current, column, direction)),
    filter: (column) => setEditing({ column, op: defaultOperatorOf(latest.current.tab.columns.find((candidate) => candidate.name === column)), value: '' }),
    hide: (column) => update((current) => setHidden(current, column, true)),
    showAllColumns: () => update((current) => ({ ...current, hidden: [] })),
    autofit: (column) => update((current) => setWidth(current, column, autofitWidth(column))),
    openColumnList: () => setShowColumns(true),
    copyColumn: (column, format) => copyColumn(column, format as 'tsv' | 'csv' | 'json'),
    copyRow: (rowIndex, format) => copyRow(rowIndex, format),
    viewCell: (rowIndex, column) => setViewing({ row: rowIndex, column }),
  }), [tab.key, results])

  useEffect(() => {
    if (notice === null) return
    const timer = setTimeout(() => { setNotice(null) }, notice.error ? 6000 : 2000)
    return () => { clearTimeout(timer) }
  }, [notice])

  if (tab.columns.length === 0 && tab.rows.length === 0 && !tab.loadingMore) {
    return <div className="dc-muted" style={{ padding: 12 }} data-dc-grid="">{t('results.emptyRows')}</div>
  }

  const editingColumn = editing === null ? undefined : tab.columns.find((column) => column.name === editing.column)
  const operators = editingColumn !== undefined && isNumericColumn(editingColumn) ? NUMBER_OPERATORS : TEXT_OPERATORS
  const customized = isCustomized(view)
  const headerProps = contextMenu === undefined ? undefined : (column: GridColumn) => contextMenu(gridColumnTarget(tab.key, column.name))
  const rowProps = contextMenu === undefined ? undefined : (rowNumber: number) => contextMenu(gridRowTarget(tab.key, rowNumber))
  // A cell's own menu (M4 round 7) replaces the row's: the cell handler stops the event before the row's trigger sees it.
  const cellProps = contextMenu === undefined ? undefined : (rowIndex: number, _colIndex: number, column: GridColumn): HTMLAttributes<HTMLElement> => {
    const trigger = contextMenu(gridCellTarget(tab.key, applied.indexes[rowIndex] ?? rowIndex, column.name))
    return { ...trigger, onContextMenu: (event) => { event.stopPropagation(); trigger.onContextMenu?.(event) } }
  }
  /** Opens the value viewer on a cell of the *view* (Enter, double-click); an outside `onViewValue` gets the row and column instead. */
  const openValue = (rowIndex: number, colIndex: number): void => {
    const column = applied.columns[colIndex] ?? null
    if (column === null) return
    if (onViewValue !== undefined) { onViewValue(applied.rows[rowIndex] ?? [], column); return }
    setViewing({ row: applied.indexes[rowIndex] ?? rowIndex, column: column.name })
  }
  const viewingColumn = viewing === null ? undefined : tab.columns.find((column) => column.name === viewing.column)
  const viewingValue = viewing === null || viewingColumn === undefined ? undefined : tab.rows[viewing.row]?.[tab.columns.indexOf(viewingColumn)]
  const insertRow = insertFor === null ? undefined : tab.rows[insertFor]
  const applyEditing = (): void => {
    if (editing === null) return
    const rule: FilterRule = { column: editing.column, op: editing.op, value: VALUELESS_OPERATORS.includes(editing.op) ? '' : editing.value }
    updateOrdering((current) => setFilter(current, rule))
    setEditing(null)
  }

  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-grid="" data-dc-grid-sorted={view.sort.length > 0 ? '' : undefined} data-dc-grid-filtered={view.filters.length > 0 ? '' : undefined}>
      <div className="dc-grid-toolbar" data-dc-grid-toolbar="">
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { const column = tab.columns[0]; setEditing({ column: applied.columns[0]?.name ?? column?.name ?? '', op: defaultOperatorOf(column), value: '' }); setShowColumns(false) }}
          title={t('grid.toolbar.filterHint')} data-dc-grid-filter-open="" aria-expanded={editing !== null}>{t('grid.toolbar.filter')}</button>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { setShowColumns((current) => !current); setEditing(null) }}
          title={t('grid.toolbar.columnsHint')} data-dc-grid-columns-open="" aria-expanded={showColumns}>
          {view.hidden.length > 0 ? t('grid.toolbar.columnsHidden', { n: view.hidden.length }) : t('grid.toolbar.columns')}
        </button>
        {customized && (
          <button type="button" className="dc-btn dc-btn-ghost" onClick={() => update((current) => ({ ...current, sort: [], filters: [], hidden: [] }))} data-dc-grid-reset="">{t('grid.toolbar.reset')}</button>
        )}
        {notice !== null && <span className={cx(notice.error ? 'dc-error' : 'dc-ok')} role={notice.error ? 'alert' : 'status'} data-dc-grid-notice="">{notice.text}</span>}
      </div>

      {editing !== null && (
        <div className="dc-grid-panel" data-dc-grid-filter-editor="" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setEditing(null) } }}>
          <select className="dc-input" value={editing.column} data-dc-grid-filter-column="" aria-label={t('grid.filter.columnLabel')}
            onChange={(event) => { const column = tab.columns.find((candidate) => candidate.name === event.target.value); setEditing({ column: event.target.value, op: defaultOperatorOf(column), value: editing.value }) }}>
            {tab.columns.map((column) => <option key={column.name} value={column.name}>{column.name}</option>)}
          </select>
          <select className="dc-input" value={editing.op} data-dc-grid-filter-operator="" aria-label={t('grid.filter.operatorLabel')} onChange={(event) => { setEditing({ ...editing, op: event.target.value as FilterOperator }) }}>
            {operators.map((operator) => <option key={operator} value={operator}>{t(`grid.filter.op.${operator}`)}</option>)}
          </select>
          {!VALUELESS_OPERATORS.includes(editing.op) && (
            <input className="dc-input dc-mono" autoFocus value={editing.value} placeholder={t('grid.filter.valuePlaceholder')} aria-label={t('grid.filter.valueLabel')} data-dc-grid-filter-value=""
              onChange={(event) => { setEditing({ ...editing, value: event.target.value }) }} onKeyDown={(event) => { if (event.key === 'Enter') applyEditing() }} />
          )}
          <button type="button" className="dc-btn dc-btn-primary" onClick={applyEditing} data-dc-grid-filter-apply="">{t('grid.filter.apply')}</button>
          <button type="button" className="dc-btn" onClick={() => { setEditing(null) }} data-dc-grid-filter-cancel="">{t('grid.filter.cancel')}</button>
          <span className="dc-muted">{t('grid.filter.hint')}</span>
        </div>
      )}

      {showColumns && (
        <div className="dc-grid-panel" data-dc-grid-column-list="" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setShowColumns(false) } }}>
          {tab.columns.map((column) => {
            const hidden = view.hidden.includes(column.name)
            return (
              <label key={column.name} className={cx('dc-grid-check', hidden && 'dc-grid-check-hidden')}>
                <input type="checkbox" checked={!hidden} data-dc-grid-column-toggle={column.name} onChange={() => { update((current) => setHidden(current, column.name, !hidden)) }} />
                <span className="dc-mono">{column.name}</span>
                <span className="dc-muted">{column.type}</span>
              </label>
            )
          })}
          {view.hidden.length > 0 && <button type="button" className="dc-btn dc-btn-ghost" onClick={() => update((current) => ({ ...current, hidden: [] }))} data-dc-grid-column-show-all="">{t('grid.columns.showAll')}</button>}
        </div>
      )}

      {(view.filters.length > 0 || customized && tab.truncated) && (
        <div className="dc-grid-panel dc-grid-filterbar" data-dc-grid-filterbar="">
          {view.filters.map((rule) => (
            <span key={rule.column} className="dc-pill" data-dc-grid-filter-chip={rule.column}>
              <span className="dc-mono">{rule.column}</span> {t(`grid.filter.op.${rule.op}`)}{rule.value === '' ? '' : ` ${rule.value}`}
              <button type="button" className="dc-grid-chip-remove" onClick={() => update((current) => removeFilter(current, rule.column))} title={t('grid.filter.clearOne')} aria-label={t('grid.filter.clearOne')} data-dc-grid-filter-remove={rule.column}>×</button>
            </span>
          ))}
          {view.filters.length > 0 && <button type="button" className="dc-btn dc-btn-ghost" onClick={() => update((current) => ({ ...current, filters: [] }))} data-dc-grid-filter-clear="">{t('grid.filter.clearAll')}</button>}
          {view.filters.length > 0 && <span className="dc-muted" style={{ marginLeft: 'auto' }} data-dc-grid-shown="">{t('grid.shown', { shown: applied.rows.length, total: tab.rows.length })}</span>}
          {customized && tab.truncated && <span className="dc-warn" title={tab.truncationReason} data-dc-grid-truncated-view="">{t('grid.truncatedView', { n: tab.rows.length })}</span>}
        </div>
      )}

      {tab.rows.length > 0 && applied.rows.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }} data-dc-grid-no-match="">{t('grid.noMatch')}</div>}

      <VirtualTable columns={applied.columns} rows={applied.rows} rowNumbers={applied.indexes} header={t('results.rowNumber')} cellText={cellText} label={t('results.gridLabel', { title: tab.title })}
        onEndReached={() => { if (tab.hasMore && !tab.loadingMore && !tab.fetchingAll && fetchingAll === null) void results.fetchNext(tab.key).catch(() => undefined) }}
        onViewValue={openValue} onCellDoubleClick={openValue} cellProps={cellProps} onCopyCell={(text) => { void copyText(text) }}
        sort={view.sort} onSort={(column, additive) => { updateOrdering((current) => toggleSort(current, column, additive)) }}
        widths={view.widths} onResize={(column, width) => { update((current) => setWidth(current, column, width === null ? autofitWidth(column) : width)) }}
        headerProps={headerProps} rowProps={rowProps} headerHint={t('grid.headerHint')} />
      <div style={{ padding: '6px 10px', display: 'flex', gap: 12, alignItems: 'center', flex: 'none' }} data-dc-grid-status="">
        {tab.rows.length >= tab.bufferedRows ? t('results.fetchedRows', { n: tab.bufferedRows }) : t('results.rows', { n: tab.rows.length, total: tab.bufferedRows })}
        {tab.truncated && <span className="dc-warn" title={tab.truncationReason} role="status">{t('results.truncated')}</span>}
        {tab.hasMore && !tab.truncated && (
          <>
            <span className="dc-muted" data-dc-grid-more="">{t('results.moreAvailable')}</span>
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} disabled={tab.loadingMore || tab.fetchingAll || fetchingAll !== null} onClick={() => { void results.fetchNext(tab.key).catch(() => undefined) }} data-dc-grid-fetch-next="">{t('results.more.continue')}</button>
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} disabled={tab.loadingMore || tab.fetchingAll || fetchingAll !== null}
              onClick={() => { const controller = new AbortController(); setFetchingAll(controller); void results.fetchAll(tab.key, controller.signal).catch(() => undefined).finally(() => setFetchingAll(null)) }} data-dc-grid-fetch-all="">{t('results.more.all')}</button>
            {tab.continuation === 'offset' && <span className="dc-muted" title={t('results.more.offsetHint')} data-dc-grid-offset-hint="">{t('results.more.offsetShort')}</span>}
          </>
        )}
        {(tab.fetchingAll || fetchingAll !== null) && (
          <span className="dc-muted" role="status" data-dc-grid-fetching="">
            {t('results.more.fetching', { n: tab.bufferedRows })}
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px', marginLeft: 6 }} onClick={() => { fetchingAll?.abort() }} data-dc-grid-fetch-stop="">{t('results.more.stop')}</button>
          </span>
        )}
        {tab.sourceNotice && <span className="dc-warn" role="status" title={tab.sourceNotice.message} data-dc-grid-source-closed="">{t('results.more.sourceClosed')}</span>}
        <span className="dc-muted" style={{ marginLeft: 'auto' }} data-dc-grid-cell-hint="">{t('grid.cellHint')}</span>
        {tab.loadingMore && <span className="dc-muted">{t('results.loading')}</span>}
        {tab.error && <span className="dc-error">{tab.error.message}</span>}
      </div>

      {insertFor !== null && insertRow !== undefined && (
        <Modal title={t('grid.copy.insertTitle')} onClose={() => { setInsertFor(null) }}>
          <div style={{ lineHeight: 1.6 }}>{t('grid.copy.insertBody', { engine: engine() })}</div>
          <input data-dc-modal-autofocus="" aria-label={t('results.export.tableLabel')} value={tableName} onChange={(event) => { setTableName(event.target.value) }} placeholder="app.orders" className="dc-input dc-mono" style={{ marginTop: 6 }} data-dc-grid-insert-table=""
            onKeyDown={(event) => { if (event.key === 'Enter' && tableName.trim() !== '') { const text = insertTextOf(insertFor, tableName.trim()); setInsertFor(null); void copyText(text) } }} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
            <button type="button" className="dc-btn" onClick={() => { setInsertFor(null) }} data-dc-grid-insert-cancel="">{t('grid.filter.cancel')}</button>
            <button type="button" className="dc-btn dc-btn-primary" disabled={tableName.trim() === ''} data-dc-grid-insert-ok=""
              onClick={() => { const text = insertTextOf(insertFor, tableName.trim()); setInsertFor(null); void copyText(text) }}>{t('grid.copy.insert')}</button>
          </div>
        </Modal>
      )}
      {viewing !== null && viewingColumn !== undefined && (
        <ValueViewer t={t} column={viewingColumn.name} type={viewingColumn.type} value={viewingValue} onClose={() => setViewing(null)} />
      )}
    </div>
  )
}
