/** The old result grid: local view sort/filter/hide, measured/resizable columns, multi-format copy, fetch-more and value viewer. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue, compareCells, displayValue } from '@dsh-data-center/driver-sdk/cells'
import type { ResultSetInfo } from '../../shared/types.ts'
import type { UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { selectActiveSqlTab } from '../store/editorStore.ts'
import { useStoreSelector } from '../store/react.ts'
import { copyText, cx, errorText, Modal, ui } from './ui.tsx'
import { useWorkbench } from './bridge.ts'
import { manifestFor } from './helpers.ts'
import { gridViewCache, type FilterRule, type SortKey } from './grid-views.ts'
import { bindGridMenu, gridCellTarget, gridColumnTarget, gridRowTarget, type CopyFormat } from './context-menu.ts'
import { copyTextOf, toInsert } from './copy-format.ts'
import { EXPORT_FORMATS, type ExportFile, type ExportFormat } from './export-formats.ts'
import { loadChunk } from '../chunk-loader.ts'
import { ValueViewer } from './ValueViewer.tsx'

type FilterOperator = 'contains' | 'notContains' | 'equals' | 'notEquals' | 'startsWith' | 'endsWith' | 'isEmpty' | 'notEmpty' | 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge'
type GridSortKey = SortKey
type GridFilterRule = FilterRule & { readonly op: FilterOperator }

const TEXT_OPS: readonly FilterOperator[] = ['contains', 'notContains', 'equals', 'notEquals', 'startsWith', 'endsWith', 'isEmpty', 'notEmpty']
const NUMBER_OPS: readonly FilterOperator[] = ['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'isEmpty', 'notEmpty']
const VALUELESS: readonly FilterOperator[] = ['isEmpty', 'notEmpty']
function opLabel(op: FilterOperator): string {
  switch (op) {
    case 'contains': return t('包含')
    case 'notContains': return t('不包含')
    case 'equals': return t('等于')
    case 'notEquals': return t('不等于')
    case 'startsWith': return t('开头是')
    case 'endsWith': return t('结尾是')
    case 'isEmpty': return t('为空')
    case 'notEmpty': return t('不为空')
    case 'eq': return '='
    case 'ne': return '≠'
    case 'lt': return '<'
    case 'le': return '≤'
    case 'gt': return '>'
    case 'ge': return '≥'
  }
}

function numeric(column: ColumnMetadata | undefined): boolean { return column !== undefined && ['integer', 'number', 'decimal'].includes(column.logicalType) }
function textOf(cell: CellValue): string { return displayValue(cell) }
function matches(cell: CellValue, rule: FilterRule, column: ColumnMetadata | undefined): boolean {
  const empty = cell.kind === 'null' || (cell.kind === 'text' && cell.value.trim() === '')
  if (rule.op === 'isEmpty') return empty
  if (rule.op === 'notEmpty') return !empty
  if (cell.kind === 'null') return false
  const raw = textOf(cell)
  if (numeric(column)) {
    const x = Number(raw); const y = Number(rule.value.trim())
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false
    switch (rule.op) { case 'eq': return x === y; case 'ne': return x !== y; case 'lt': return x < y; case 'le': return x <= y; case 'gt': return x > y; case 'ge': return x >= y; default: return false }
  }
  const text = raw.toLowerCase(); const value = rule.value.toLowerCase()
  switch (rule.op) {
    case 'contains': return text.includes(value); case 'notContains': return !text.includes(value); case 'equals': return text === value
    case 'notEquals': return text !== value; case 'startsWith': return text.startsWith(value); case 'endsWith': return text.endsWith(value); default: return false
  }
}

function compareRows(left: readonly CellValue[], right: readonly CellValue[], indexes: ReadonlyMap<string, number>, keys: readonly SortKey[]): number {
  for (const key of keys) {
    const index = indexes.get(key.column); if (index === undefined) continue
    const a = left[index] ?? { kind: 'null' as const }; const b = right[index] ?? { kind: 'null' as const }
    if (a.kind === 'null' || b.kind === 'null') { if (a.kind === b.kind) continue; return a.kind === 'null' ? 1 : -1 }
    const compared = compareCells(a, b)
    if (compared !== 0) return key.direction === 'asc' ? compared : -compared
  }
  return 0
}
interface GridFocus { readonly row: number; readonly col: number }
function gridFocusStep(key: string, focus: GridFocus, rows: number, cols: number, page: number, modifiers: { readonly ctrlKey: boolean; readonly metaKey: boolean }): GridFocus | null {
  const clamp = (value: number, max: number): number => Math.max(0, Math.min(max, value))
  const ctrl = modifiers.ctrlKey || modifiers.metaKey
  const row = clamp(focus.row, rows - 1); const col = clamp(focus.col, cols - 1)
  switch (key) {
    case 'ArrowUp': return { row: clamp(row - 1, rows - 1), col }
    case 'ArrowDown': return { row: clamp(row + 1, rows - 1), col }
    case 'ArrowLeft': return { row, col: clamp(col - 1, cols - 1) }
    case 'ArrowRight': return { row, col: clamp(col + 1, cols - 1) }
    case 'PageUp': return { row: clamp(row - Math.max(1, page), rows - 1), col }
    case 'PageDown': return { row: clamp(row + Math.max(1, page), rows - 1), col }
    case 'Home': return ctrl ? { row: 0, col: 0 } : { row, col: 0 }
    case 'End': return ctrl ? { row: rows - 1, col: cols - 1 } : { row, col: cols - 1 }
    default: return null
  }
}

export function ResultGrid({ result, rows, error, busy, fetching, tabKey, onFetchMore, onFetchAll, onRelease }: {
  readonly result: ResultSetInfo
  readonly rows: readonly (readonly CellValue[])[]
  /** Last page / continuation failure for this result. */
  readonly error?: UiError
  readonly busy: boolean
  readonly fetching: boolean
  readonly tabKey: string
  onFetchMore(): void
  onFetchAll(): Promise<void>
  onRelease(): void
}): ReactNode {
  const cached = gridViewCache.get(result.resultId)
  const { stores, contextMenu } = useWorkbench()
  const activeSqlTab = useStoreSelector(stores.editor.store, selectActiveSqlTab)
  const connections = useStoreSelector(stores.connections.store, (state) => state.connections)
  const drivers = useStoreSelector(stores.connections.store, (state) => state.drivers)
  const [sort, setSort] = useState<readonly GridSortKey[]>(() => cached?.sort ?? [])
  const [filters, setFilters] = useState<readonly GridFilterRule[]>(() => (cached?.filters ?? []) as readonly GridFilterRule[])
  const [hidden, setHidden] = useState<readonly string[]>(() => cached?.hidden ?? [])
  const [manualWidths, setManualWidths] = useState<Readonly<Record<string, number>>>(() => cached?.widths ?? {})
  const [editing, setEditing] = useState<{ column: string; op: FilterOperator; value: string }>()
  const [showColumns, setShowColumns] = useState(false)
  const [viewing, setViewing] = useState<{ column: ColumnMetadata; value: CellValue; row: number }>()
  const [insertFor, setInsertFor] = useState<number>()
  const [insertExportScope, setInsertExportScope] = useState<'view' | 'all'>()
  const [insertTable, setInsertTable] = useState('')
  const [notice, setNotice] = useState('')
  const [fetchingAll, setFetchingAll] = useState(false)
  const [gridFocus, setGridFocus] = useState<GridFocus>({ row: -1, col: 0 })
  const gridScroll = useRef<HTMLDivElement>(null)
  const lastAutoFetch = useRef(0)
  const pendingGridFocus = useRef<{ readonly row: number; readonly col: number } | undefined>(undefined)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [rowHeight, setRowHeight] = useState(25)
  const swallowedClick = useRef(false)

  useEffect(() => {
    // Bounded LRU keyed by Host result id; the result store evicts on release/clear/close.
    gridViewCache.set(result.resultId, { sort, filters, hidden, widths: manualWidths })
  }, [result.resultId, sort, filters, hidden, manualWidths])

  const indexes = useMemo(() => new Map(result.columns.map((column, index) => [column.name, index] as const)), [result.columns])
  const visibleColumns = useMemo(() => result.columns.map((column, index) => ({ column, index })).filter(({ column }) => !hidden.includes(column.name)), [result.columns, hidden])
  const displayed = useMemo(() => {
    const kept: number[] = []
    rows.forEach((row, index) => { if (filters.every((rule) => matches(row[indexes.get(rule.column) ?? -1] ?? { kind: 'null' }, rule, result.columns[indexes.get(rule.column) ?? -1]))) kept.push(index) })
    if (sort.length > 0) kept.sort((a, b) => compareRows(rows[a]!, rows[b]!, indexes, sort) || a - b)
    return kept
  }, [rows, filters, sort, indexes, result.columns])
  useEffect(() => {
    if (displayed.length === 0) return
    const row = displayed.includes(gridFocus.row) ? gridFocus.row : displayed[0]!
    const col = Math.min(gridFocus.col, visibleColumns.length)
    if (row !== gridFocus.row || col !== gridFocus.col) setGridFocus({ row, col })
  }, [displayed, visibleColumns.length, gridFocus.row, gridFocus.col])
  const overscan = 8
  const windowStart = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)
  const windowEnd = Math.min(displayed.length, Math.max(windowStart + 1, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan))
  const visibleRows = displayed.slice(windowStart, windowEnd)
  const hasRows = displayed.length > 0
  useEffect(() => {
    const element = gridScroll.current
    if (element === null) return
    const measure = (): void => {
      setViewportHeight(element.clientHeight)
      const row = element.querySelector<HTMLElement>('tbody tr[data-dc-row]')
      const measured = row?.getBoundingClientRect().height ?? 0
      if (measured > 0) setRowHeight(measured)
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    // Observe the row that is actually rendered first right now (the virtual window can start anywhere).
    const firstRow = element.querySelector<HTMLElement>('tbody tr[data-dc-row]')
    if (firstRow !== null) observer?.observe(firstRow)
    return () => { observer?.disconnect() }
  }, [hasRows, windowStart])
  useEffect(() => {
    const pending = pendingGridFocus.current
    if (pending === undefined) return
    const target = gridScroll.current?.querySelector<HTMLElement>(`[data-dc-row="${pending.row}"] [data-dc-grid-col="${pending.col}"]`)
    if (target === null || target === undefined) return
    pendingGridFocus.current = undefined
    target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
  const measuredWidths = useMemo(() => result.columns.map((column) => {
    const index = indexes.get(column.name)!
    const sample = rows.slice(0, 120).reduce((max, row) => Math.max(max, textOf(row[index] ?? { kind: 'null' }).length), 0)
    return Math.max(76, Math.min(430, Math.ceil(Math.max(column.name.length + column.nativeType.length / 2 + 4, Math.min(sample, 52)) * 7.4 + 24)))
  }), [result.columns, rows, indexes])
  const widthOf = (column: ColumnMetadata): number => manualWidths[column.name] ?? measuredWidths[indexes.get(column.name)!] ?? 120
  const totalWidth = 52 + visibleColumns.reduce((sum, { column }) => sum + widthOf(column), 0)
  const customized = sort.length > 0 || filters.length > 0 || hidden.length > 0
  const editedColumn = editing === undefined ? undefined : result.columns.find((column) => column.name === editing.column)
  const operators = numeric(editedColumn) ? NUMBER_OPS : TEXT_OPS
  const notices = [...new Set([notice, ...result.truncated.map((reason) => t('结果被截断：{reason}', { reason }))])].filter((value) => value !== '')
  const connection = connections.find((item) => item.id === activeSqlTab?.targetRef?.connectionId)
  const profile = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)?.authoring

  const copyBlock = async (text: string): Promise<void> => {
    const ok = await copyText(text)
    setNotice(ok ? t('已复制 {text}', { text: text.length > 60 ? `${text.slice(0, 60)}…` : text }) : t('复制失败（浏览器未允许剪贴板）'))
    if (ok) setTimeout(() => setNotice(''), 1800)
  }
  const copyCell = async (cell: CellValue): Promise<void> => { await copyBlock(clipboardValue(cell)) }
  const filterColumn = (column: string): void => {
    const target = result.columns.find((candidate) => candidate.name === column)
    setEditing({ column, op: numeric(target) ? 'eq' : 'contains', value: '' }); setShowColumns(false)
  }
  const applyFilter = (): void => {
    if (editing === undefined) return
    const rule: GridFilterRule = { column: editing.column, op: editing.op, value: VALUELESS.includes(editing.op) ? '' : editing.value }
    setFilters((current) => [...current.filter((item) => item.column !== rule.column), rule]); setEditing(undefined)
  }
  const toggleSort = (column: string, additive: boolean): void => {
    setSort((current) => {
      const existing = current.find((item) => item.column === column)
      const others = additive ? current.filter((item) => item.column !== column) : []
      if (existing === undefined) return [...others, { column, direction: 'asc' }]
      if (existing.direction === 'asc') return [...others, { column, direction: 'desc' }]
      return others
    })
  }
  const setSortDirection = (column: string, direction: 'asc' | 'desc' | null): void => {
    setSort((current) => {
      const existing = current.find((item) => item.column === column)
      if (direction === null) return current.filter((item) => item.column !== column)
      if (existing === undefined) return [...current, { column, direction }]
      return current.map((item) => item.column === column ? { column, direction } : item)
    })
  }
  const hideColumn = (column: string): void => { setHidden((current) => current.includes(column) ? current : [...current, column]); setEditing((current) => current?.column === column ? undefined : current) }
  const autofitColumn = (column: string): void => { setManualWidths((current) => { const next = { ...current }; delete next[column]; return next }) }
  const startResize = (event: React.MouseEvent<HTMLElement>, column: string, startWidth: number): void => {
    if (event.button !== 0) return
    event.preventDefault(); event.stopPropagation()
    const startX = event.clientX
    let moved = false
    // Mousemove outpaces React commits: coalesce width updates into one commit per animation frame.
    let frame: number | undefined
    let pendingWidth = startWidth
    const flush = (): void => {
      frame = undefined
      setManualWidths((current) => ({ ...current, [column]: pendingWidth }))
    }
    const move = (e: MouseEvent): void => {
      const delta = e.clientX - startX
      if (!moved && Math.abs(delta) < 3) return
      moved = true
      pendingWidth = Math.min(1000, Math.max(60, Math.round(startWidth + delta)))
      frame ??= requestAnimationFrame(flush)
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up)
      if (frame !== undefined) { cancelAnimationFrame(frame); flush() }
      if (moved) swallowedClick.current = true
    }
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up)
  }
  const runFetchAll = (): void => {
    setFetchingAll(true)
    void onFetchAll().finally(() => setFetchingAll(false))
  }
  const downloadExport = (file: ExportFile): void => {
    const part: BlobPart = 'text' in file ? file.text : new Uint8Array(file.bytes)
    const blob = new Blob([part], { type: file.mime })
    const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = file.filename; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const startLocalExport = (scope: 'view' | 'all', format: ExportFormat): void => {
    if (format === 'insert') { setInsertTable(''); setInsertExportScope(scope); return }
    const columns = scope === 'view' ? visibleColumns.map(({ column }) => column) : result.columns
    const source = scope === 'view' ? displayed.map((rowIndex) => rows[rowIndex] ?? []) : rows
    void (async () => {
      try {
        const { exportRows } = await loadChunk('exporters')
        const file = exportRows(format, columns, source, {
          ...(profile === undefined ? {} : { dialect: profile }),
          ...(connection === undefined ? {} : { connection: connection.name }), ...(activeSqlTab === undefined ? {} : { statement: activeSqlTab.text }),
        })
        downloadExport(file)
        setNotice(t('已导出 {rows} 行（{columns} 列）为 {format}。', { rows: source.length, columns: columns.length, format: format.toUpperCase() }))
        setTimeout(() => setNotice(''), 2200)
      } catch (cause) { setNotice(t('导出失败：{message}', { message: cause instanceof Error ? cause.message : String(cause) })) }
    })()
  }
  const confirmInsert = (): void => {
    if (insertTable.trim() === '') return
    const dialect = profile
    if (insertFor !== undefined) {
      const row = rows[insertFor]
      if (row === undefined) return
      const columns = visibleColumns.map(({ column }) => column)
      const values = visibleColumns.map(({ index }) => row[index] ?? { kind: 'null' as const })
      const sql = toInsert(columns, values, insertTable.trim(), dialect)
      setInsertFor(undefined)
      void copyBlock(sql)
      return
    }
    if (insertExportScope === undefined) return
    const columns = insertExportScope === 'view' ? visibleColumns.map(({ column }) => column) : result.columns
    const source = insertExportScope === 'view' ? displayed.map((rowIndex) => rows[rowIndex] ?? []) : rows
    void (async () => {
      try {
        const { exportRows } = await loadChunk('exporters')
        const file = exportRows('insert', columns, source, { ...(dialect === undefined ? {} : { dialect }), table: insertTable.trim() })
        downloadExport(file); setNotice(t('已导出 {rows} 行 INSERT 脚本。', { rows: source.length })); setTimeout(() => setNotice(''), 2200)
      } catch (cause) { setNotice(t('导出失败：{message}', { message: cause instanceof Error ? cause.message : String(cause) })) }
    })()
    setInsertExportScope(undefined)
  }
  const cellKeyDown = (event: React.KeyboardEvent<HTMLElement>, rowIndex: number, col: number, cell: CellValue | undefined, column: ColumnMetadata | undefined): void => {
    if (event.nativeEvent.isComposing) return
    if (col > 0 && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c' && cell !== undefined) {
      event.preventDefault(); void copyCell(cell); return
    }
    if (col > 0 && event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey && cell !== undefined && column !== undefined) {
      event.preventDefault(); setViewing({ column, value: cell, row: rowIndex }); return
    }
    const position = displayed.indexOf(rowIndex)
    if (position < 0) return
    const page = Math.max(1, Math.floor((gridScroll.current?.clientHeight ?? 300) / rowHeight) - 1)
    const next = gridFocusStep(event.key, { row: position, col }, displayed.length, visibleColumns.length + 1, page, event)
    if (next === null) return
    event.preventDefault()
    const targetRow = displayed[next.row]!
    setGridFocus({ row: targetRow, col: next.col })
    pendingGridFocus.current = { row: targetRow, col: next.col }
    const scroll = gridScroll.current
    if (scroll !== null) {
      const top = next.row * rowHeight
      const bottom = top + rowHeight
      if (top < scroll.scrollTop) { scroll.scrollTop = top; setScrollTop(top) }
      else if (bottom > scroll.scrollTop + scroll.clientHeight) { const offset = bottom - scroll.clientHeight; scroll.scrollTop = offset; setScrollTop(offset) }
    }
  }

  // Bind the shared DSH context-menu actions for this mounted result grid. Every render replaces the
  // handler so copy/sort/filter closures see the latest fetched rows and view.
  useEffect(() => bindGridMenu(tabKey, {
    sortDirection: (column) => sort.find((item) => item.column === column)?.direction ?? null,
    sort: setSortDirection,
    filter: filterColumn,
    hide: hideColumn,
    showAllColumns: () => setHidden([]),
    autofit: autofitColumn,
    openColumnList: () => { setShowColumns(true); setEditing(undefined) },
    copyColumn: async (column, format) => {
      if (format === 'insert') return
      const index = indexes.get(column); if (index === undefined) return
      const definition = result.columns[index]!
      await copyBlock(copyTextOf(format, [definition], displayed.map((rowIndex) => [rows[rowIndex]?.[index] ?? { kind: 'null' as const }])))
    },
    copyRow: async (rowIndex, format) => {
      if (format === 'insert') { setInsertTable(''); setInsertFor(rowIndex); return }
      const row = rows[rowIndex]; if (row === undefined) return
      const columns = visibleColumns.map(({ column }) => column)
      const values = visibleColumns.map(({ index }) => row[index] ?? { kind: 'null' as const })
      await copyBlock(copyTextOf(format, columns, [values]))
    },
    viewCell: (rowIndex, column) => {
      const index = indexes.get(column); const definition = result.columns[index ?? -1]; const row = rows[rowIndex]
      if (index === undefined || definition === undefined || row === undefined) return
      setViewing({ column: definition, value: row[index] ?? { kind: 'null' }, row: rowIndex })
    },
  }))

  const gridColumns = visibleColumns.map(({ column, index }) => ({ ...column, index }))
  const metaLine = t('结果 {rows} 行 · {created} · 保留到 {expires}', { rows: result.rowCount, created: new Date(result.createdAt).toLocaleTimeString(), expires: new Date(result.expiresAt).toLocaleTimeString() }) + (result.continuationMode === 'offset' ? ` · ${t('按偏移重查，无 ORDER BY 时顺序不保证')}` : '')

  return (
    <div className="dc-panel" style={{ flex: 1, minWidth: 0 }} data-dc-grid="" data-dc-result={result.resultId} data-dc-grid-sorted={sort.length > 0 ? '' : undefined} data-dc-grid-filtered={filters.length > 0 ? '' : undefined}>
      <div className="dc-grid-toolbar" data-dc-grid-toolbar="">
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => filterColumn(visibleColumns[0]?.column.name ?? result.columns[0]?.name ?? '')} title={t('按列筛选已取回的行（不重新查询数据库）；列头右键有完整菜单')} data-dc-grid-filter-open="" aria-expanded={editing !== undefined}>{t('筛选')}</button>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { setShowColumns((value) => !value); setEditing(undefined) }} title={t('显示或隐藏列；列头右键可 resize / autofit / 复制列')} data-dc-grid-columns-open="" aria-expanded={showColumns}>{hidden.length > 0 ? t('列（已隐藏 {count}）', { count: hidden.length }) : t('列')}</button>
        {customized && <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { setSort([]); setFilters([]); setHidden([]); setNotice(t('已重置本地视图（不重新查询）')) }} data-dc-grid-reset="">{t('重置')}</button>}
        <select className="dc-input" style={{ width: 'auto', padding: '0 5px', flex: 'none' }} value="" disabled={rows.length === 0 || result.columns.length === 0}
          aria-label={t('本地导出已取回的结果')} data-dc-local-export="" title={t('下载已取回的行为本地文件；当前视图按排序、筛选和可见列导出')}
          onChange={(event) => { const value = event.currentTarget.value; event.currentTarget.value = ''; if (value === '') return; const [scope, format] = value.split(':') as ['view' | 'all', ExportFormat]; startLocalExport(scope, format) }}>
          <option value="">{t('本地导出…')}</option>
          <optgroup label={t('当前视图 · {rows} 行 / {columns} 列', { rows: displayed.length, columns: visibleColumns.length })}>
            {EXPORT_FORMATS.map((format) => <option key={`view-${format}`} value={`view:${format}`}>{format.toUpperCase()}</option>)}
          </optgroup>
          <optgroup label={t('全部已取回 · {rows} 行 / {columns} 列', { rows: rows.length, columns: result.columns.length })}>
            {EXPORT_FORMATS.map((format) => <option key={`all-${format}`} value={`all:${format}`}>{format.toUpperCase()}</option>)}
          </optgroup>
        </select>
        <span className="dc-muted" style={{ marginLeft: 6 }}>{metaLine}</span>
        <span style={{ flex: 1 }} />
        {notices.map((text) => <span key={text} className="dc-warn" role="status" data-dc-grid-notice="">{text}</span>)}
        {result.sourceClosed && <span className="dc-warn" data-dc-grid-source-closed="">{t('结果源已关闭')}</span>}
        <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={onRelease} title={t('立即释放 Host 为该结果保留的游标与缓冲')}>{t('释放结果')}</button>
        {fetching && <span className="dc-muted">{t('正在获取下一批…')}</span>}
      </div>
      {error !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px', flex: 'none' }} data-dc-grid-error="">{errorText(error)}</div>}
      {editing !== undefined && (
        <div className="dc-grid-panel" data-dc-grid-filter-editor="" onKeyDown={(event) => { if (event.key === 'Escape') setEditing(undefined) }}>
          <select className="dc-input" value={editing.column} aria-label={t('筛选列')} onChange={(event) => { const column = result.columns.find((candidate) => candidate.name === event.target.value); setEditing({ ...editing, column: event.target.value, op: numeric(column) ? 'eq' : 'contains' }) }}>{result.columns.map((column) => <option key={column.name} value={column.name}>{column.name}</option>)}</select>
          <select className="dc-input" value={editing.op} aria-label={t('筛选条件')} onChange={(event) => setEditing({ ...editing, op: event.target.value as FilterOperator })}>{operators.map((operator) => <option key={operator} value={operator}>{opLabel(operator)}</option>)}</select>
          {!VALUELESS.includes(editing.op) && <input className="dc-input dc-mono" autoFocus value={editing.value} placeholder={t('筛选值')} aria-label={t('筛选值')} onChange={(event) => setEditing({ ...editing, value: event.target.value })} onKeyDown={(event) => { if (event.key === 'Enter') applyFilter() }} />}
          <button type="button" className="dc-btn dc-btn-primary" onClick={applyFilter} data-dc-grid-filter-apply="">{t('应用')}</button>
          <button type="button" className="dc-btn" onClick={() => setEditing(undefined)}>{t('取消')}</button>
          <span className="dc-muted">{t('只在本地重排 / 过滤已取回的行，不修改数据库或服务端结果。')}</span>
        </div>
      )}
      {showColumns && (
        <div className="dc-grid-panel" data-dc-grid-column-list="">
          {result.columns.map((column) => {
            const isHidden = hidden.includes(column.name)
            const width = widthOf(column)
            return (
              <label key={column.name} className={cx('dc-grid-check', isHidden && 'dc-grid-check-hidden')}>
                <input type="checkbox" checked={!isHidden} onChange={() => setHidden((current) => isHidden ? current.filter((name) => name !== column.name) : [...current, column.name])} />
                <span className="dc-mono">{column.name}</span><span className="dc-muted">{column.logicalType}</span>
                <span className="dc-muted">{width}px</span>
                {manualWidths[column.name] !== undefined && <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px' }} onClick={(event) => { event.preventDefault(); autofitColumn(column.name) }} title={t('恢复 {column} 的自动列宽', { column: column.name })}>{t('自适应')}</button>}
              </label>
            )
          })}
          {hidden.length > 0 && <button type="button" className="dc-btn dc-btn-ghost" onClick={() => setHidden([])}>{t('显示全部列')}</button>}
        </div>
      )}
      {(filters.length > 0 || customized) && (
        <div className="dc-grid-panel dc-grid-filterbar" data-dc-grid-filterbar="">
          {filters.map((rule) => <span key={rule.column} className="dc-pill"><span className="dc-mono">{rule.column}</span> {opLabel(rule.op)}{rule.value === '' ? '' : ` ${rule.value}`}<button type="button" className="dc-grid-chip-remove" aria-label={t('移除此筛选')} onClick={() => setFilters((current) => current.filter((item) => item.column !== rule.column))}>×</button></span>)}
          {filters.length > 0 && <button type="button" className="dc-btn dc-btn-ghost" onClick={() => setFilters([])}>{t('清除筛选')}</button>}
          {filters.length > 0 && <span className="dc-muted" style={{ marginLeft: 'auto' }}>{t('显示 {shown} / {total}', { shown: displayed.length, total: rows.length })}</span>}
          {customized && (result.hasMore || result.truncated.length > 0) && <span className="dc-warn">{t('当前视图只覆盖已取回的 {rows} 行；不是对整表的过滤结果。', { rows: rows.length })}</span>}
        </div>
      )}
      {result.columns.length === 0 ? <div className="dc-muted" style={{ padding: 12 }} data-dc-grid-empty="">{t('语句已执行，没有返回结果集（影响 {rows} 行）。', { rows: result.affectedRows ?? 0 })}</div> : rows.length === 0 && !busy ? <div className="dc-muted" style={{ padding: 12 }} data-dc-grid-empty="">{t('没有返回行。')}</div> : (
        <>
          {rows.length > 0 && displayed.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px' }} data-dc-grid-no-match="">{t('没有匹配当前筛选的行。')}</div>}
          <div ref={gridScroll} onScroll={(event) => {
            const element = event.currentTarget
            setScrollTop(element.scrollTop)
            if (!result.hasMore || result.sourceClosed || busy || fetching) return
            if (element.scrollTop + element.clientHeight < element.scrollHeight - 120) return
            const now = Date.now()
            if (now - lastAutoFetch.current < 800) return
            lastAutoFetch.current = now; onFetchMore()
          }} style={{ overflow: 'auto', flex: 1, minHeight: 0 }} data-dc-grid-virtual="">
            <table className="dc-grid-table" role="grid" aria-label={t('查询结果')} aria-rowcount={displayed.length + 1} aria-colcount={gridColumns.length + 1} style={{ width: totalWidth }}>
              <colgroup><col style={{ width: 52 }} />{gridColumns.map((column) => <col key={column.name} style={{ width: widthOf(column) }} />)}</colgroup>
              <thead><tr role="row" aria-rowindex={1}>
                <th className="dc-grid-th dc-grid-muted" role="columnheader" aria-colindex={1} scope="col">#</th>
                {gridColumns.map((column, visibleIndex) => { const position = sort.findIndex((key) => key.column === column.name); const direction = position < 0 ? '' : sort[position]!.direction
                  const columnTrigger = contextMenu.getTriggerProps(gridColumnTarget(tabKey, column.name))
                  return (
                    <th key={`${column.name}-${column.index}`} {...columnTrigger} className="dc-grid-th" role="columnheader" aria-colindex={visibleIndex + 2} scope="col" data-dc-column={column.name} aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : 'none'} data-dc-sort={direction}
                      title={t('{name}\n{native} / {logical}{flags}\n点击排序；Shift+点击追加排序；右键打开列菜单；拖动右边缘调列宽，双击自适应', { name: column.name, native: column.nativeType, logical: column.logicalType, flags: `${column.nullable ? ` · ${t('可空')}` : ''}${column.editable ? ` · ${t('可编辑')}` : ''}${column.generated ? ` · ${t('生成列')}` : ''}${column.identity ? ` · ${t('标识列')}` : ''}` })}
                      onClick={(event) => { if (swallowedClick.current) { swallowedClick.current = false; return } toggleSort(column.name, event.shiftKey) }}>
                      <span className="dc-grid-sort" aria-hidden="true">{direction === 'asc' ? '▲' : direction === 'desc' ? '▼' : ''}{position >= 1 ? position + 1 : ''}</span>{column.name}<span className="dc-grid-muted" style={{ marginLeft: 6 }}>{column.nativeType}</span>
                      <span className="dc-grid-resizer" title={t('拖动调整列宽；双击自适应')} aria-hidden="true" data-dc-resizer={column.name}
                        onMouseDown={(event) => startResize(event, column.name, widthOf(column))}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => { event.preventDefault(); event.stopPropagation(); autofitColumn(column.name) }} />
                    </th>
                  )
                })}
              </tr></thead>
              <tbody>
                {windowStart > 0 && <tr aria-hidden="true"><td colSpan={gridColumns.length + 1} style={{ padding: 0, border: 'none', height: windowStart * rowHeight }} /></tr>}
                {visibleRows.map((rowIndex, offset) => {
                  const viewPosition = windowStart + offset
                  const row = rows[rowIndex] ?? []
                  const rowTrigger = contextMenu.getTriggerProps(gridRowTarget(tabKey, rowIndex), {
                    onKeyDown: (event) => cellKeyDown(event, rowIndex, 0, undefined, undefined),
                  })
                  return (
                    <tr key={rowIndex} onContextMenu={rowTrigger.onContextMenu} role="row" aria-rowindex={viewPosition + 2} data-dc-row={rowIndex}>
                      <th onKeyDown={rowTrigger.onKeyDown} className="dc-grid-th dc-grid-muted" role="rowheader" scope="row" data-dc-grid-col={0}
                        tabIndex={gridFocus.row === rowIndex && gridFocus.col === 0 ? 0 : -1} onFocus={() => setGridFocus({ row: rowIndex, col: 0 })}
                        style={{ position: 'static' }}>{rowIndex + 1}</th>
                      {gridColumns.map((column, visibleIndex) => { const cell = row[column.index] ?? { kind: 'null' as const }; const text = textOf(cell)
                        const cellTrigger = contextMenu.getTriggerProps(gridCellTarget(tabKey, rowIndex, column.name), {
                          onContextMenu: (event) => { event.stopPropagation() },
                          onKeyDown: (event) => cellKeyDown(event, rowIndex, visibleIndex + 1, cell, column),
                        })
                        return <td key={column.index} {...cellTrigger} className="dc-grid-td" role="gridcell" title={text} data-dc-null={cell.kind === 'null' ? '' : undefined} data-dc-column={column.name}
                          data-dc-grid-col={visibleIndex + 1} tabIndex={gridFocus.row === rowIndex && gridFocus.col === visibleIndex + 1 ? 0 : -1} onFocus={() => setGridFocus({ row: rowIndex, col: visibleIndex + 1 })}
                          onDoubleClick={() => setViewing({ column, value: cell, row: rowIndex })}
                          style={cell.kind === 'number' || cell.kind === 'int64' || cell.kind === 'decimal' ? { textAlign: 'right' } : undefined}>{text}</td>
                      })}
                    </tr>
                  )
                })}
                {windowEnd < displayed.length && <tr aria-hidden="true"><td colSpan={gridColumns.length + 1} style={{ padding: 0, border: 'none', height: (displayed.length - windowEnd) * rowHeight }} /></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div style={{ padding: '6px 10px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', flex: 'none' }} data-dc-grid-status="">
        <span className="dc-muted">{t('已取回 {rows} 行', { rows: rows.length })}{result.rowCount > rows.length ? t('（首轮报告 {rows} 行）', { rows: result.rowCount }) : ''}</span>
        {result.truncated.length > 0 && <span className="dc-warn">{t('已到预算上限：{reasons}', { reasons: result.truncated.join(' / ') })}</span>}
        {result.hasMore && !result.sourceClosed && (
          <>
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} disabled={busy || fetching || fetchingAll} onClick={onFetchMore} data-dc-grid-fetch-next="">{t('继续获取')}</button>
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} disabled={busy || fetching || fetchingAll} onClick={runFetchAll} data-dc-grid-fetch-all="">{t('查看全部')}</button>
          </>
        )}
        {fetchingAll && <span className="dc-muted" role="status">{t('正在查看全部已取回 {rows} 行…', { rows: rows.length })}</span>}
        {result.sourceState === 'expired' && <span className="dc-error">{t('结果已过期')}</span>}
        <span className="dc-muted" style={{ marginLeft: 'auto' }}>{t('双击单元格查看值；右键打开菜单；拖动列头右边缘调宽')}</span>
      </div>
      {viewing !== undefined && (
        <ValueViewer key={`${viewing.row}:${viewing.column.name}`} column={viewing.column} value={viewing.value} rowIndex={viewing.row} onClose={() => setViewing(undefined)} />
      )}
      {(insertFor !== undefined || insertExportScope !== undefined) && (
        <Modal title={insertFor === undefined ? t('导出为 INSERT 脚本') : t('复制为 INSERT 语句')} onClose={() => { setInsertFor(undefined); setInsertExportScope(undefined) }} wide>
          <div style={{ lineHeight: 1.6 }}>{insertFor === undefined ? (insertExportScope === 'view' ? t('把当前视图 {rows} 行 / {columns} 列导出为 INSERT 语句。', { rows: displayed.length, columns: visibleColumns.length }) : t('把全部已取回 {rows} 行 / {columns} 列导出为 INSERT 语句。', { rows: rows.length, columns: result.columns.length })) : t('把这一行的可见列复制为 SQL 字面量。')}{t('请输入目标表名（可包含 schema，如')} <code>main.users</code>{t('）；字符字面量会按当前连接的 SQL 方言转义，不会执行。')}</div>
          <input className="dc-input dc-mono" autoFocus aria-label={t('INSERT 目标表名')} placeholder={t('表名，如 users 或 schema.users')} value={insertTable}
            onChange={(event) => setInsertTable(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && insertTable.trim() !== '') confirmInsert() }} />
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
            <button type="button" className="dc-btn dc-btn-primary" disabled={insertTable.trim() === ''} onClick={confirmInsert}>{insertFor === undefined ? t('下载 INSERT 脚本') : t('复制 INSERT')}</button>
            <button type="button" className="dc-btn" onClick={() => { setInsertFor(undefined); setInsertExportScope(undefined) }}>{t('取消')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}
