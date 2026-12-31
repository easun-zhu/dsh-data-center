/** The old result grid: local view sort/filter/hide, measured/resizable columns, multi-format copy, next-page fetch and value viewer. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue, compareCells, displayValue } from '@dsh-data-center/driver-sdk/cells'
import type { EditOperation, ResultEditBinding, ResultSetInfo, TransactionView } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { selectActiveSqlTab } from '../store/editorStore.ts'
import { selectActiveForTab } from '../store/transactionStore.ts'
import type { Store } from '../store/store.ts'
import { useStoreSelector } from '../store/react.ts'
import { copyText, cx, Modal, ui } from './ui.tsx'
import { useWorkbench } from './bridge.ts'
import { formatDuration, manifestFor } from './helpers.ts'
import { computePinLayout, gridViewCache, moveColumnOrder, moveIndexOrder, normalizeColumnOrder, normalizeIndexOrder, ROW_NUMBER_WIDTH, type FilterRule, type SortKey } from './grid-views.ts'
import { bindGridMenu, gridCellTarget, gridColumnTarget, gridRowTarget } from './context-menu.ts'
import { copyTextOf, STANDARD_SQL_DIALECT, toInsert } from './copy-format.ts'
import { suggestInsertTable } from './insert-target.ts'
import { formatIdentifierInput } from '../../shared/sql-identifiers.ts'
import { ValueViewer } from './ValueViewer.tsx'
import { RowViewer } from './RowViewer.tsx'
import { cellDisplay, columnTitle, truncatedNotice } from './cell-display.ts'
import { ErrorCard } from './ErrorCard.tsx'
import { resultEditUnavailableText } from './result-edit-reason.ts'
import { useChunk } from '../use-chunk.ts'
import type { ResultRowEditorRequest } from './ResultEditor.tsx'

type FilterOperator = 'contains' | 'notContains' | 'equals' | 'notEquals' | 'startsWith' | 'endsWith' | 'isEmpty' | 'notEmpty' | 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge'
type GridSortKey = SortKey
type GridFilterRule = FilterRule & { readonly op: FilterOperator }
type GridDragGhost =
  | {
    readonly kind: 'column'
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly headerHeight: number
    readonly rowHeight: number
    readonly name: string
    readonly nativeType: string
    readonly rows: readonly { readonly rowIndex: number; readonly text: string }[]
  }
  | {
    readonly kind: 'row'
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly cells: readonly { readonly text: string; readonly left: number; readonly width: number; readonly number?: boolean }[]
  }

const TEXT_OPS: readonly FilterOperator[] = ['contains', 'notContains', 'equals', 'notEquals', 'startsWith', 'endsWith', 'isEmpty', 'notEmpty']
const NO_TRANSACTIONS_STATE: { readonly transactions: readonly TransactionView[] } = { transactions: [] }
const NO_TRANSACTION_STORE: Store<{ readonly transactions: readonly TransactionView[] }> = {
  getSnapshot: () => NO_TRANSACTIONS_STATE,
  subscribe: () => () => undefined,
}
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

export function ResultGrid({ result, rows, error, busy, fetching, tabKey, statementSql, onFetchMore, onFetchAll }: {
  readonly result: ResultSetInfo
  readonly rows: readonly (readonly CellValue[])[]
  /** Last page / continuation failure for this result. */
  readonly error?: UiError
  readonly busy: boolean
  readonly fetching: boolean
  readonly tabKey: string
  readonly statementSql?: string
  onFetchMore(): void
  onFetchAll(): Promise<void>
}): ReactNode {
  const cached = gridViewCache.get(result.resultId)
  const { stores, contextMenu } = useWorkbench()
  const activeSqlTab = useStoreSelector(stores.editor.store, selectActiveSqlTab)
  const transactionStore = (stores.transactions as unknown as { readonly store?: Store<{ readonly transactions: readonly TransactionView[] }> } | undefined)?.store ?? NO_TRANSACTION_STORE
  const activeTransaction = useStoreSelector(transactionStore, (state) => selectActiveForTab(state.transactions, tabKey))
  const connections = useStoreSelector(stores.connections.store, (state) => state.connections)
  const drivers = useStoreSelector(stores.connections.store, (state) => state.drivers)
  const gridStyle = useStoreSelector(stores.preferences.store, (state) => state.prefs?.preferences.results.gridStyle ?? 'grid')
  const zebraStripes = useStoreSelector(stores.preferences.store, (state) => state.prefs?.preferences.results.zebraStripes ?? true)
  const fieldAlignment = useStoreSelector(stores.preferences.store, (state) => state.prefs?.preferences.results.fieldAlignment ?? 'center')
  const [sort, setSort] = useState<readonly GridSortKey[]>(() => cached?.sort ?? [])
  const [filters, setFilters] = useState<readonly GridFilterRule[]>(() => (cached?.filters ?? []) as readonly GridFilterRule[])
  const [columnOrder, setColumnOrder] = useState<readonly number[]>(() => normalizeColumnOrder(cached?.columnOrder, result.columns.length))
  const [rowOrder, setRowOrder] = useState<readonly number[]>(() => normalizeIndexOrder(cached?.rowOrder, rows.length))
  const [hidden, setHidden] = useState<readonly string[]>(() => cached?.hidden ?? [])
  const [manualWidths, setManualWidths] = useState<Readonly<Record<string, number>>>(() => cached?.widths ?? {})
  const [pinnedThrough, setPinnedThrough] = useState<string | undefined>(() => cached?.pinnedThrough)
  const [editing, setEditing] = useState<{ column: string; op: FilterOperator; value: string }>()
  const [showColumns, setShowColumns] = useState(false)
  const [viewing, setViewing] = useState<{ column: ColumnMetadata; value: CellValue; row: number }>()
  const [viewingRow, setViewingRow] = useState<number>()
  const [insertFor, setInsertFor] = useState<number>()
  const [insertTable, setInsertTable] = useState('')
  const [notice, setNotice] = useState('')
  const [fetchingAll, setFetchingAll] = useState(false)
  const [gridFocus, setGridFocus] = useState<GridFocus>({ row: -1, col: 0 })
  const [columnDrag, setColumnDrag] = useState<{ readonly source: number; readonly target: number; readonly after: boolean }>()
  const [rowDrag, setRowDrag] = useState<{ readonly source: number; readonly target: number; readonly after: boolean }>()
  const [dragGhost, setDragGhost] = useState<GridDragGhost>()
  const gridScroll = useRef<HTMLDivElement>(null)
  const columnDragCleanup = useRef<(() => void) | undefined>(undefined)
  const rowDragCleanup = useRef<(() => void) | undefined>(undefined)
  const dragGhostRef = useRef<HTMLDivElement>(null)
  const dragGhostFrame = useRef<number | undefined>(undefined)
  const dragGhostPoint = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined)
  const lastAutoFetch = useRef(0)
  const pendingGridFocus = useRef<{ readonly row: number; readonly col: number } | undefined>(undefined)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [rowHeight, setRowHeight] = useState(25)
  const swallowedClick = useRef(false)
  const [editBinding, setEditBinding] = useState<ResultEditBinding>()
  const [editResolveError, setEditResolveError] = useState<UiError>()
  const [editResolving, setEditResolving] = useState(false)
  const [rowEditor, setRowEditor] = useState<ResultRowEditorRequest>()
  const [confirmedKey, setConfirmedKey] = useState<readonly string[]>()
  const [deletingRow, setDeletingRow] = useState<number>()
  const resultEditChunk = useChunk('result-edit', rowEditor !== undefined || deletingRow !== undefined)

  useEffect(() => {
    // Bounded LRU keyed by Host result id; the result store evicts on release/clear/close.
    gridViewCache.set(result.resultId, { sort, filters, columnOrder, rowOrder, hidden, widths: manualWidths, pinnedThrough })
  }, [result.resultId, sort, filters, columnOrder, rowOrder, hidden, manualWidths, pinnedThrough])

  useEffect(() => () => {
    columnDragCleanup.current?.()
    rowDragCleanup.current?.()
    if (dragGhostFrame.current !== undefined) cancelAnimationFrame(dragGhostFrame.current)
  }, [])

  useEffect(() => {
    setRowEditor(undefined); setConfirmedKey(undefined); setDeletingRow(undefined)
    setEditBinding(undefined); setEditResolveError(undefined)
    const resolver = (stores.commands as typeof stores.commands | undefined)?.tableEdit?.resolveResult
    if (resolver === undefined || statementSql === undefined || statementSql.trim() === '' || result.columns.length === 0) {
      setEditResolving(false)
      return
    }
    let cancelled = false
    setEditResolving(true)
    void resolver({
      target: { connectionId: result.scope.connectionId, expectedRevision: result.scope.connectionRevision, namespace: result.scope.namespace },
      sql: statementSql,
      columns: result.columns.map((column) => column.name),
    }).then((binding) => {
      if (!cancelled) setEditBinding(binding)
    }).catch((cause: unknown) => {
      if (!cancelled) setEditResolveError(toUiError(cause))
    }).finally(() => {
      if (!cancelled) setEditResolving(false)
    })
    return () => { cancelled = true }
  }, [result.resultId, statementSql, stores.commands])

  const indexes = useMemo(() => new Map(result.columns.map((column, index) => [column.name, index] as const)), [result.columns])
  const orderedColumns = useMemo(() => normalizeColumnOrder(columnOrder, result.columns.length)
    .map((index) => ({ column: result.columns[index]!, index })), [columnOrder, result.columns])
  const visibleColumns = useMemo(() => orderedColumns.filter(({ column }) => !hidden.includes(column.name)), [orderedColumns, hidden])
  const orderedRowIndexes = useMemo(() => normalizeIndexOrder(rowOrder, rows.length), [rowOrder, rows.length])
  const displayed = useMemo(() => {
    const kept = orderedRowIndexes.filter((index) => {
      const row = rows[index]!
      return filters.every((rule) => matches(row[indexes.get(rule.column) ?? -1] ?? { kind: 'null' }, rule, result.columns[indexes.get(rule.column) ?? -1]))
    })
    if (sort.length > 0) kept.sort((a, b) => compareRows(rows[a]!, rows[b]!, indexes, sort) || a - b)
    return kept
  }, [orderedRowIndexes, rows, filters, sort, indexes, result.columns])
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
  }, [hasRows, windowStart, gridStyle])
  const measuredWidths = useMemo(() => result.columns.map((column) => {
    const index = indexes.get(column.name)!
    const sample = rows.slice(0, 120).reduce((max, row) => Math.max(max, textOf(row[index] ?? { kind: 'null' }).length), 0)
    return Math.max(76, Math.min(430, Math.ceil(Math.max(column.name.length + column.nativeType.length / 2 + 4, Math.min(sample, 52)) * 7.4 + 24)))
  }), [result.columns, rows, indexes])
  const widthOf = (column: ColumnMetadata): number => manualWidths[column.name] ?? measuredWidths[indexes.get(column.name)!] ?? 120
  // Frozen columns: the boundary and every visible column left of it, plus the row-number column.
  const pin = computePinLayout(visibleColumns.map(({ column }) => column), (name) => widthOf(result.columns[indexes.get(name)!]!), pinnedThrough)
  const totalWidth = ROW_NUMBER_WIDTH + visibleColumns.reduce((sum, { column }) => sum + widthOf(column), 0)
  const customized = sort.length > 0 || filters.length > 0 || hidden.length > 0 || pinnedThrough !== undefined
    || columnOrder.some((index, position) => index !== position)
    || orderedRowIndexes.some((index, position) => index !== position)
  useEffect(() => {
    const pending = pendingGridFocus.current
    if (pending === undefined) return
    const target = gridScroll.current?.querySelector<HTMLElement>(`[data-dc-row="${pending.row}"] [data-dc-grid-col="${pending.col}"]`)
    if (target === null || target === undefined) return
    pendingGridFocus.current = undefined
    target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    // scrollIntoView knows nothing about frozen columns: pull the cell out from under them.
    const scroll = gridScroll.current
    if (scroll !== null && pin.width > 0) {
      const covered = scroll.getBoundingClientRect().left + pin.width - target.getBoundingClientRect().left
      if (covered > 0) scroll.scrollLeft -= covered
    }
  })
  const editedColumn = editing === undefined ? undefined : result.columns.find((column) => column.name === editing.column)
  const operators = numeric(editedColumn) ? NUMBER_OPS : TEXT_OPS
  const notices = [...new Set([notice, ...result.truncated.map((reason) => t('结果被截断：{reason}', { reason }))])].filter((value) => value !== '')
  const connection = connections.find((item) => item.id === activeSqlTab?.targetRef?.connectionId)
  const profile = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)?.authoring
  const suggestedInsertTable = suggestInsertTable(statementSql, profile, result.columns)
  const supportedEditBinding = editBinding?.supported === true ? editBinding : undefined
  const LoadedRowEditor = resultEditChunk.module?.ResultRowEditor
  const LoadedRowDeleteDialog = resultEditChunk.module?.ResultRowDeleteDialog
  const editDisabledReason = editResolving ? t('正在判断当前结果集是否可编辑…')
    : editResolveError !== undefined ? editResolveError.message
      : activeTransaction !== undefined ? t('当前 SQL 标签还有未提交的手动事务，请先提交或回滚后再编辑结果集。')
        : busy ? t('当前标签正在执行，结果返回后才能编辑。')
          : statementSql === undefined || statementSql.trim() === '' ? t('缺少当前结果对应的 SQL 语句。')
            : editBinding === undefined ? t('当前结果集不可编辑。')
              : editBinding.supported ? undefined : resultEditUnavailableText(editBinding.reason)
  const canModifyResult = supportedEditBinding !== undefined && editDisabledReason === undefined

  /**
   * One result-set mutation is a three-step operation. Its progress lives in the workbench-level UI
   * store because starting the refresh run replaces this grid (and unmounts every component here).
   */
  const runEditOperation = async (action: 'insert' | 'edit' | 'delete', operations: readonly EditOperation[], identityColumns?: readonly string[]): Promise<void> => {
    const binding = supportedEditBinding
    if (binding === undefined) return
    const title = action === 'insert' ? t('新增一行 · 执行日志') : action === 'edit' ? t('编辑当前行 · 执行日志') : t('删除当前行 · 执行日志')
    const operationStartedAt = Date.now()
    const operationId = stores.ui.beginOperation(title, tabKey)
    const finishStep = (key: string, startedAt: number, status: 'completed' | 'failed' | 'cancelled', detail?: string): void => {
      stores.ui.finishOperationStep(operationId, key, {
        status, durationMs: Math.max(0, Date.now() - startedAt), ...(detail === undefined ? {} : { detail }),
      })
    }
    const target = {
      connectionId: result.scope.connectionId, expectedRevision: result.scope.connectionRevision, namespace: result.scope.namespace,
    }
    const previewStartedAt = Date.now()
    stores.ui.addOperationStep(operationId, {
      key: 'preview', startedAt: previewStartedAt,
      runningText: t('正在生成数据修改预览并校验语句…'),
      completedText: t('数据修改语句已生成并校验'),
      failedText: t('数据修改预览失败'),
      cancelledText: t('数据修改预览已取消'),
    })
    let preview
    try {
      preview = await stores.commands.tableEdit.previewBatch({
        target, object: binding.object, operations: [...operations],
        ...(action !== 'insert' && binding.requiresIdentityConfirmation && identityColumns !== undefined ? { confirmedKey: [...identityColumns] } : {}),
      })
    } catch (cause) {
      finishStep('preview', previewStartedAt, 'failed', toUiError(cause).message)
      stores.ui.finishOperation(operationId, 'failed')
      return
    }
    finishStep('preview', previewStartedAt, 'completed', t('{count} 条语句', { count: preview.statements.length }))

    const modifyStartedAt = Date.now()
    stores.ui.addOperationStep(operationId, {
      key: 'modify', startedAt: modifyStartedAt,
      runningText: t('数据修改语句执行中…'),
      completedText: t('数据修改语句执行完成'),
      failedText: t('数据修改语句执行失败'),
      cancelledText: t('数据修改语句已取消'),
    })
    let applied
    try {
      applied = await stores.commands.tableEdit.apply({ previewId: preview.previewId, digest: preview.digest })
    } catch (cause) {
      finishStep('modify', modifyStartedAt, 'failed', toUiError(cause).message)
      stores.ui.finishOperation(operationId, 'failed')
      return
    }
    const modifyDuration = Math.max(0, Date.now() - modifyStartedAt)
    finishStep('modify', modifyStartedAt, 'completed', t('影响 {rows} 行', { rows: applied.affectedRows }))

    const queryStartedAt = Date.now()
    stores.ui.addOperationStep(operationId, {
      key: 'query', startedAt: queryStartedAt,
      runningText: t('查询语句执行中（用于刷新结果）…'),
      completedText: t('查询语句执行完成，结果已刷新'),
      failedText: t('查询语句执行失败，结果未刷新'),
      cancelledText: t('查询语句已取消，结果未刷新'),
    })
    if (statementSql === undefined || statementSql.trim() === '') {
      finishStep('query', queryStartedAt, 'failed', t('缺少用于刷新结果的 SQL 语句。'))
      stores.ui.finishOperation(operationId, 'failed')
      return
    }
    let settled
    try {
      settled = await stores.runs.executeAndWait(tabKey, 'current', statementSql)
    } catch (cause) {
      finishStep('query', queryStartedAt, 'failed', toUiError(cause).message)
      stores.ui.finishOperation(operationId, 'failed')
      return
    }
    const queryDuration = Math.max(0, Date.now() - queryStartedAt)
    const refreshError = settled?.error ?? stores.runs.store.get().errors[tabKey]
    if (settled?.state !== 'completed' || refreshError !== undefined) {
      const cancelled = settled?.state === 'cancelled'
      finishStep('query', queryStartedAt, cancelled ? 'cancelled' : 'failed', refreshError?.message ?? t('查询未完成，结果没有刷新。'))
      stores.ui.finishOperation(operationId, cancelled ? 'cancelled' : 'failed')
      return
    }
    const totalDuration = Math.max(0, Date.now() - operationStartedAt)
    finishStep('query', queryStartedAt, 'completed')
    stores.ui.finishOperation(operationId, 'completed')
    const durations = { modify: formatDuration(modifyDuration), query: formatDuration(queryDuration), total: formatDuration(totalDuration) }
    const summary = action === 'insert'
      ? t('已新增一行，影响 {rows} 行；修改语句耗时 {modify}，查询耗时 {query}，总耗时 {total}，结果已刷新。', { rows: applied.affectedRows, ...durations })
      : action === 'edit'
        ? t('已保存当前行修改，影响 {rows} 行；修改语句耗时 {modify}，查询耗时 {query}，总耗时 {total}，结果已刷新。', { rows: applied.affectedRows, ...durations })
        : t('已删除当前行，影响 {rows} 行；修改语句耗时 {modify}，查询耗时 {query}，总耗时 {total}，结果已刷新。', { rows: applied.affectedRows, ...durations })
    stores.ui.notify(summary)
  }

  const openEditRow = (rowIndex: number): void => {
    if (!canModifyResult || rows[rowIndex] === undefined) return
    setRowEditor({ mode: 'edit', rowIndex })
  }
  const openDeleteRow = (rowIndex: number): void => {
    if (!canModifyResult || rows[rowIndex] === undefined) return
    setDeletingRow(rowIndex)
  }
  const openInsertRow = (): void => {
    if (!canModifyResult) return
    setRowEditor({ mode: 'insert' })
  }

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
  const moveDragGhost = (x: number, y: number): void => {
    dragGhostPoint.current = { x, y }
    if (dragGhostFrame.current !== undefined) return
    const paint = (): void => {
      if (dragGhostRef.current === null) {
        dragGhostFrame.current = requestAnimationFrame(paint)
        return
      }
      dragGhostFrame.current = undefined
      const point = dragGhostPoint.current
      if (point !== undefined) dragGhostRef.current.style.transform = `translate3d(${point.x}px, ${point.y}px, 0)`
    }
    dragGhostFrame.current = requestAnimationFrame(paint)
  }
  const clearDragGhost = (): void => {
    if (dragGhostFrame.current !== undefined) {
      cancelAnimationFrame(dragGhostFrame.current)
      dragGhostFrame.current = undefined
    }
    dragGhostPoint.current = undefined
    setDragGhost(undefined)
  }
  const startColumnDrag = (event: React.MouseEvent<HTMLElement>, source: number): void => {
    if (event.button !== 0 || (event.target as HTMLElement | null)?.closest('[data-dc-resizer]') !== null) return
    clearDragGhost()
    columnDragCleanup.current?.()
    const row = event.currentTarget.parentElement
    if (row === null) return
    const headers = [...row.querySelectorAll<HTMLElement>('th[data-dc-column-index]')].map((element) => ({
      index: Number(element.dataset.dcColumnIndex),
      rect: element.getBoundingClientRect(),
    })).filter((item) => Number.isInteger(item.index))
    if (headers.length === 0) return
    const column = result.columns[source]
    if (column === undefined) return
    const scroll = gridScroll.current
    const sourceRect = event.currentTarget.getBoundingClientRect()
    const viewport = scroll?.getBoundingClientRect()
    const ghostRows = scroll === null || viewport === undefined ? [] : [...scroll.querySelectorAll<HTMLElement>('tbody tr[data-dc-row]')]
      .map((element) => ({ rowIndex: Number(element.dataset.dcRow), rect: element.getBoundingClientRect() }))
      .filter((item) => Number.isInteger(item.rowIndex) && item.rect.bottom > viewport.top + sourceRect.height && item.rect.top < viewport.bottom)
      .sort((left, right) => left.rect.top - right.rect.top)
      .map(({ rowIndex }) => ({ rowIndex, text: textOf(rows[rowIndex]?.[source] ?? { kind: 'null' }) }))
    const columnGhost: Extract<GridDragGhost, { readonly kind: 'column' }> = {
      kind: 'column', x: sourceRect.left, y: sourceRect.top,
      width: Math.max(60, sourceRect.width),
      height: Math.min(sourceRect.height + ghostRows.length * rowHeight, viewport === undefined ? Number.POSITIVE_INFINITY : viewport.bottom - sourceRect.top),
      headerHeight: sourceRect.height, rowHeight,
      name: column.name, nativeType: column.nativeType, rows: ghostRows,
    }
    const startX = event.clientX
    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    let moved = false
    let ghostShown = false
    let latest: { readonly target: number; readonly after: boolean } | undefined
    const cleanup = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      if (columnDragCleanup.current === cleanup) columnDragCleanup.current = undefined
    }
    const move = (next: MouseEvent): void => {
      if (!moved && Math.abs(next.clientX - startX) < 4) return
      if (!moved) {
        moved = true
        document.body.style.cursor = 'grabbing'
        document.body.style.userSelect = 'none'
        next.preventDefault()
      }
      const ghostX = columnGhost.x + next.clientX - startX
      if (!ghostShown) {
        ghostShown = true
        setDragGhost({ ...columnGhost, x: ghostX })
      }
      moveDragGhost(ghostX, columnGhost.y)
      const inside = headers.find(({ rect }) => next.clientX >= rect.left && next.clientX <= rect.right)
      const first = headers[0]!
      const last = headers[headers.length - 1]!
      const hit = inside !== undefined
        ? { target: inside.index, after: next.clientX >= inside.rect.left + inside.rect.width / 2 }
        : next.clientX < first.rect.left
          ? { target: first.index, after: false }
          : { target: last.index, after: true }
      latest = hit
      setColumnDrag({ source, target: hit.target, after: hit.after })
    }
    const up = (): void => {
      cleanup()
      clearDragGhost()
      setColumnDrag(undefined)
      if (!moved) return
      swallowedClick.current = true
      window.setTimeout(() => { swallowedClick.current = false }, 0)
      if (latest === undefined || latest.target === source) return
      const hiddenIndexes = new Set(result.columns.flatMap((column, index) => hidden.includes(column.name) ? [index] : []))
      const target = latest
      setColumnOrder((current) => moveColumnOrder(current, source, target.target, target.after, hiddenIndexes))
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    columnDragCleanup.current = cleanup
  }
  const startRowDrag = (event: React.MouseEvent<HTMLElement>, source: number): void => {
    if (event.button !== 0) return
    clearDragGhost()
    rowDragCleanup.current?.()
    const scroll = gridScroll.current
    if (scroll === null) return
    const rowElement = event.currentTarget.closest('tr')
    if (rowElement === null) return
    const startY = event.clientY
    const rowRect = rowElement.getBoundingClientRect()
    const scrollRect = scroll.getBoundingClientRect()
    const scrollLeft = scroll.scrollLeft
    const cells: { readonly text: string; readonly left: number; readonly width: number; readonly number?: boolean }[] = []
    const numberSticky = pin.boundary !== undefined
    cells.push({ text: String(source + 1), left: numberSticky ? 0 : -scrollLeft, width: ROW_NUMBER_WIDTH, number: true })
    let offset = ROW_NUMBER_WIDTH
    for (const { column, index } of visibleColumns) {
      const width = widthOf(column)
      const frozen = pin.frozen.has(column.name)
      cells.push({
        text: textOf(rows[source]?.[index] ?? { kind: 'null' }),
        left: frozen ? (pin.leftOf.get(column.name) ?? offset) : offset - scrollLeft,
        width,
      })
      offset += width
    }
    const rowGhost: Extract<GridDragGhost, { readonly kind: 'row' }> = {
      kind: 'row', x: scrollRect.left, y: rowRect.top, width: scrollRect.width, height: rowRect.height, cells,
    }
    const grabOffsetY = startY - rowRect.top
    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    let moved = false
    let ghostShown = false
    let latest: { readonly target: number; readonly after: boolean } | undefined
    const cleanup = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      if (rowDragCleanup.current === cleanup) rowDragCleanup.current = undefined
    }
    const move = (next: MouseEvent): void => {
      if (!moved && Math.abs(next.clientY - startY) < 4) return
      if (!moved) {
        moved = true
        document.body.style.cursor = 'grabbing'
        document.body.style.userSelect = 'none'
        next.preventDefault()
      }
      const ghostY = next.clientY - grabOffsetY
      if (!ghostShown) {
        ghostShown = true
        setDragGhost({ ...rowGhost, y: ghostY })
      }
      moveDragGhost(rowGhost.x, ghostY)
      const viewport = scroll.getBoundingClientRect()
      const edge = Math.max(24, rowHeight * 1.5)
      if (next.clientY < viewport.top + edge) scroll.scrollTop -= rowHeight * 2
      else if (next.clientY > viewport.bottom - edge) scroll.scrollTop += rowHeight * 2
      const visible = [...scroll.querySelectorAll<HTMLElement>('tbody tr[data-dc-row]')].map((element) => ({
        index: Number(element.dataset.dcRow),
        rect: element.getBoundingClientRect(),
      })).filter((item) => Number.isInteger(item.index) && item.rect.height > 0)
      if (visible.length === 0) return
      const inside = visible.find(({ rect }) => next.clientY >= rect.top && next.clientY <= rect.bottom)
      const first = visible[0]!
      const last = visible[visible.length - 1]!
      const hit = inside !== undefined
        ? { target: inside.index, after: next.clientY >= inside.rect.top + inside.rect.height / 2 }
        : next.clientY < first.rect.top
          ? { target: first.index, after: false }
          : { target: last.index, after: true }
      latest = hit
      setRowDrag({ source, target: hit.target, after: hit.after })
    }
    const up = (): void => {
      cleanup()
      clearDragGhost()
      setRowDrag(undefined)
      if (!moved || latest === undefined || latest.target === source) return
      const target = latest
      const visibleRows = new Set(displayed)
      const hiddenRows = new Set<number>()
      for (let index = 0; index < rows.length; index += 1) if (!visibleRows.has(index)) hiddenRows.add(index)
      let base = [...orderedRowIndexes]
      if (sort.length > 0) {
        base = Array.from({ length: rows.length }, (_unused, index) => index)
        base.sort((left, right) => compareRows(rows[left]!, rows[right]!, indexes, sort) || left - right)
      }
      setRowOrder(moveIndexOrder(base, source, target.target, target.after, hiddenRows))
      if (sort.length > 0) setSort([])
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    rowDragCleanup.current = cleanup
  }
  const runFetchAll = (): void => {
    setFetchingAll(true)
    void onFetchAll().finally(() => setFetchingAll(false))
  }
  const confirmInsert = (): void => {
    if (insertTable.trim() === '' || formatIdentifierInput(insertTable.trim(), profile ?? STANDARD_SQL_DIALECT) === undefined) return
    const dialect = profile
    if (insertFor !== undefined) {
      const row = rows[insertFor]
      if (row === undefined) return
      const columns = visibleColumns.map(({ column }) => column)
      const values = visibleColumns.map(({ index }) => row[index] ?? { kind: 'null' as const })
      const sql = toInsert(columns, values, insertTable.trim(), dialect)
      setInsertFor(undefined)
      void copyBlock(sql)
    }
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
    pinBoundary: () => pinnedThrough,
    pinThrough: (column) => setPinnedThrough(column),
    unpin: () => setPinnedThrough(undefined),
    copyColumn: async (column, format) => {
      if (format === 'insert') return
      const index = indexes.get(column); if (index === undefined) return
      const definition = result.columns[index]!
      await copyBlock(copyTextOf(format, [definition], displayed.map((rowIndex) => [rows[rowIndex]?.[index] ?? { kind: 'null' as const }])))
    },
    copyRow: async (rowIndex, format) => {
      if (format === 'insert') { setInsertTable(suggestedInsertTable ?? ''); setInsertFor(rowIndex); return }
      const row = rows[rowIndex]; if (row === undefined) return
      const columns = visibleColumns.map(({ column }) => column)
      const values = visibleColumns.map(({ index }) => row[index] ?? { kind: 'null' as const })
      await copyBlock(copyTextOf(format, columns, [values]))
    },
    viewRow: (rowIndex) => setViewingRow(rowIndex),
    viewCell: (rowIndex, column) => {
      const index = indexes.get(column); const definition = result.columns[index ?? -1]; const row = rows[rowIndex]
      if (index === undefined || definition === undefined || row === undefined) return
      setViewing({ column: definition, value: row[index] ?? { kind: 'null' }, row: rowIndex })
    },
    rowEditState: (rowIndex) => {
      const available = canModifyResult && rows[rowIndex] !== undefined
      const disabledReason = available ? undefined : editDisabledReason
      return {
        canEdit: available,
        canDelete: available,
        ...(disabledReason === undefined ? {} : { disabledReason }),
      }
    },
    editRow: openEditRow,
    deleteRow: openDeleteRow,
  }))

  const gridColumns = visibleColumns.map(({ column, index }) => ({ ...column, index }))
  const viewedRow = viewingRow === undefined ? undefined : rows[viewingRow]
  const metaLine = t('结果 {rows} 行 · {created} · 保留到 {expires}', { rows: result.rowCount, created: new Date(result.createdAt).toLocaleTimeString(), expires: new Date(result.expiresAt).toLocaleTimeString() }) + (result.continuationMode === 'offset' ? ` · ${t('按偏移重查，无 ORDER BY 时顺序不保证')}` : '')

  return (
    <div className="dc-panel" style={{ flex: 1, minWidth: 0 }} data-dc-grid="" data-dc-result={result.resultId} data-dc-grid-sorted={sort.length > 0 ? '' : undefined} data-dc-grid-filtered={filters.length > 0 ? '' : undefined} data-dc-grid-pinned={pinnedThrough}>
      <div className="dc-grid-toolbar" data-dc-grid-toolbar="">
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => filterColumn(visibleColumns[0]?.column.name ?? result.columns[0]?.name ?? '')} title={t('按列筛选已取回的行（不重新查询数据库）；列头右键有完整菜单')} data-dc-grid-filter-open="" aria-expanded={editing !== undefined}>{t('筛选')}</button>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { setShowColumns((value) => !value); setEditing(undefined) }} title={t('显示或隐藏列；列头右键可 resize / autofit / 复制列')} data-dc-grid-columns-open="" aria-expanded={showColumns}>{hidden.length > 0 ? t('列（已隐藏 {count}）', { count: hidden.length }) : t('列')}</button>
        {customized && <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { setSort([]); setFilters([]); setColumnOrder(result.columns.map((_column, index) => index)); setRowOrder(rows.map((_row, index) => index)); setHidden([]); setPinnedThrough(undefined); setNotice(t('已重置本地视图（不重新查询）')) }} data-dc-grid-reset="">{t('重置')}</button>}
        <span className="dc-muted" style={{ marginLeft: 6 }}>{metaLine}</span>
        <span style={{ flex: 1 }} />
        {notices.map((text) => <span key={text} className="dc-warn" role="status" data-dc-grid-notice="">{text}</span>)}
        {result.sourceClosed && <span className="dc-warn" data-dc-grid-source-closed="">{t('结果源已关闭')}</span>}
        {fetching && <span className="dc-muted">{t('正在获取下一批…')}</span>}
      </div>
      {error !== undefined && <ErrorCard error={error} testId="data-dc-grid-error" />}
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
          {orderedColumns.map(({ column }) => {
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
            <table className="dc-grid-table" data-dc-grid-style={gridStyle} data-dc-grid-zebra={zebraStripes ? '' : undefined} data-dc-grid-alignment={fieldAlignment} role="grid" aria-label={t('查询结果')} aria-rowcount={displayed.length + 1} aria-colcount={gridColumns.length + 1} style={{ width: totalWidth }}>
              <colgroup><col style={{ width: ROW_NUMBER_WIDTH }} />{gridColumns.map((column) => <col key={column.name} style={{ width: widthOf(column) }} />)}</colgroup>
              <thead><tr role="row" aria-rowindex={1}>
                <th className={cx('dc-grid-th dc-grid-muted', pin.boundary !== undefined && 'dc-grid-pinned')} role="columnheader" aria-colindex={1} scope="col" style={pin.boundary === undefined ? undefined : { left: 0 }}>#</th>
                {gridColumns.map((column, visibleIndex) => { const position = sort.findIndex((key) => key.column === column.name); const direction = position < 0 ? '' : sort[position]!.direction
                  const columnTrigger = contextMenu.getTriggerProps(gridColumnTarget(tabKey, column.name))
                  const frozen = pin.frozen.has(column.name)
                  return (
                    <th key={`${column.name}-${column.index}`} {...columnTrigger}
                      className={cx('dc-grid-th', frozen && 'dc-grid-pinned', frozen && column.name === pin.boundary && 'dc-grid-pin-edge',
                        columnDrag?.source === column.index && 'dc-grid-th-dragging',
                        columnDrag?.target === column.index && columnDrag.source !== column.index && (columnDrag.after ? 'dc-grid-th-drop-after' : 'dc-grid-th-drop-before'))}
                      role="columnheader" aria-colindex={visibleIndex + 2} scope="col" data-dc-column={column.name} data-dc-column-index={column.index}
                      aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : 'none'} data-dc-sort={direction}
                      style={frozen ? { left: pin.leftOf.get(column.name) } : undefined}
                      title={columnTitle(column, `${column.nullable ? ` · ${t('可空')}` : ''}${column.editable ? ` · ${t('可编辑')}` : ''}${column.generated ? ` · ${t('生成列')}` : ''}${column.identity ? ` · ${t('标识列')}` : ''}`, t('点击排序；Shift+点击追加排序；右键打开列菜单；拖动右边缘调列宽，双击自适应')) + (frozen ? `\n${t('已固定：横向滚动时不动；列头右键可取消')}` : '')}
                      onMouseDown={(event) => startColumnDrag(event, column.index)}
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
                    <tr key={rowIndex} onContextMenu={rowTrigger.onContextMenu} className={cx(rowDrag?.source === rowIndex && 'dc-grid-row-dragging', rowDrag?.target === rowIndex && rowDrag.source !== rowIndex && (rowDrag.after ? 'dc-grid-row-drop-after' : 'dc-grid-row-drop-before'))} role="row" aria-rowindex={viewPosition + 2} data-dc-row={rowIndex} data-dc-row-alt={viewPosition % 2 === 1 ? '' : undefined}>
                      <th onKeyDown={rowTrigger.onKeyDown} className={cx('dc-grid-th dc-grid-muted', pin.boundary !== undefined && 'dc-grid-pinned')} role="rowheader" scope="row" data-dc-grid-col={0}
                        data-dc-row-number="" data-dc-row-drag-handle={rowIndex} onMouseDown={(event) => startRowDrag(event, rowIndex)}
                        tabIndex={gridFocus.row === rowIndex && gridFocus.col === 0 ? 0 : -1} onFocus={() => setGridFocus({ row: rowIndex, col: 0 })}
                        style={pin.boundary === undefined ? { position: 'static' } : { left: 0 }}>{rowIndex + 1}</th>
                      {gridColumns.map((column, visibleIndex) => { const cell = row[column.index] ?? { kind: 'null' as const }; const display = cellDisplay(cell)
                        const cellTrigger = contextMenu.getTriggerProps(gridCellTarget(tabKey, rowIndex, column.name), {
                          onContextMenu: (event) => { event.stopPropagation() },
                          onKeyDown: (event) => cellKeyDown(event, rowIndex, visibleIndex + 1, cell, column),
                        })
                        const frozen = pin.frozen.has(column.name)
                        const cut = display.truncated ? truncatedNotice(cell) : undefined
                        return <td key={column.index} {...cellTrigger} className={cx('dc-grid-td', frozen && 'dc-grid-pinned', frozen && column.name === pin.boundary && 'dc-grid-pin-edge', cell.kind === 'json' && 'dc-grid-td-json',
                          columnDrag?.source === column.index && 'dc-grid-cell-dragging',
                          columnDrag?.target === column.index && columnDrag.source !== column.index && (columnDrag.after ? 'dc-grid-cell-drop-after' : 'dc-grid-cell-drop-before'))} role="gridcell" title={display.title} data-dc-null={cell.kind === 'null' ? '' : undefined} data-dc-column={column.name}
                          data-dc-cell-kind={cell.kind} data-dc-truncated={display.truncated ? '' : undefined} data-dc-clipped={display.clipped ? '' : undefined}
                          data-dc-grid-col={visibleIndex + 1} tabIndex={gridFocus.row === rowIndex && gridFocus.col === visibleIndex + 1 ? 0 : -1} onFocus={() => setGridFocus({ row: rowIndex, col: visibleIndex + 1 })}
                          onDoubleClick={() => setViewing({ column, value: cell, row: rowIndex })}
                          style={frozen ? { left: pin.leftOf.get(column.name) } : undefined}>{display.text}{cut !== undefined && <span className="dc-warn dc-grid-cut" data-dc-truncation-mark="" title={cut}>✂</span>}</td>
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
        <button type="button" className="dc-btn dc-btn-ghost" disabled={!canModifyResult}
          title={editDisabledReason ?? t('在弹框中填写字段并新增一行，保存后立即写入数据库')}
          onClick={openInsertRow} data-dc-result-add-row="">{t('新增一行')}</button>
        <span className="dc-muted">{t('已取回 {rows} 行', { rows: rows.length })}{result.rowCount > rows.length ? t('（首轮报告 {rows} 行）', { rows: result.rowCount }) : ''}</span>
        {result.truncated.length > 0 && <span className="dc-warn">{t('已到预算上限：{reasons}', { reasons: result.truncated.join(' / ') })}</span>}
        {result.hasMore && !result.sourceClosed && (
          <>
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} disabled={busy || fetching || fetchingAll} onClick={onFetchMore} data-dc-grid-fetch-next="">{t('下一页')}</button>
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} disabled={busy || fetching || fetchingAll} onClick={runFetchAll} data-dc-grid-fetch-all="">{t('查看全部')}</button>
          </>
        )}
        {fetchingAll && <span className="dc-muted" role="status">{t('正在查看全部已取回 {rows} 行…', { rows: rows.length })}</span>}
        {result.sourceState === 'expired' && <span className="dc-error">{t('结果已过期')}</span>}
        <span className="dc-muted" style={{ marginLeft: 'auto' }}>{t('拖序号调行序；拖列头调列序；双击看值；右键菜单')}</span>
      </div>
      {viewing !== undefined && (
        <ValueViewer key={`${viewing.row}:${viewing.column.name}`} column={viewing.column} value={viewing.value} rowIndex={viewing.row} onClose={() => setViewing(undefined)} />
      )}
      {viewingRow !== undefined && viewedRow !== undefined && (
        <RowViewer columns={result.columns} row={viewedRow} rowIndex={viewingRow} scope={result.scope} statementSql={statementSql} onClose={() => setViewingRow(undefined)} />
      )}
      {insertFor !== undefined && (
        <Modal title={t('复制为 INSERT 语句')} onClose={() => { setInsertFor(undefined) }} wide>
          <div style={{ lineHeight: 1.6 }}>{t('把这一行的可见列复制为 SQL 字面量。')}{t('请输入目标表名（可包含 schema，如')} <code>main.users</code>{t('）；字符字面量会按当前连接的 SQL 方言转义，不会执行。')}</div>
          <input className="dc-input dc-mono" autoFocus aria-label={t('INSERT 目标表名')} placeholder={t('表名，如 users 或 schema.users')} value={insertTable}
            title={suggestedInsertTable !== undefined && insertTable === suggestedInsertTable ? t('已从当前单表查询自动识别，可修改') : undefined}
            onChange={(event) => setInsertTable(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && formatIdentifierInput(insertTable.trim(), profile ?? STANDARD_SQL_DIALECT) !== undefined) confirmInsert() }} />
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
            <button type="button" className="dc-btn dc-btn-primary" disabled={insertTable.trim() === '' || formatIdentifierInput(insertTable.trim(), profile ?? STANDARD_SQL_DIALECT) === undefined} onClick={confirmInsert}>{t('复制 INSERT')}</button>
            <button type="button" className="dc-btn" onClick={() => { setInsertFor(undefined) }}>{t('取消')}</button>
          </div>
        </Modal>
      )}
      {rowEditor !== undefined && supportedEditBinding !== undefined && canModifyResult && (
        LoadedRowEditor !== undefined ? <LoadedRowEditor
          key={`${result.resultId}:${rowEditor.mode}:${rowEditor.mode === 'edit' ? rowEditor.rowIndex : 'new'}`}
          result={result} rows={rows} binding={supportedEditBinding} request={rowEditor}
          confirmedKey={confirmedKey} onConfirmKey={(columns) => setConfirmedKey([...columns])}
          ui={stores.ui} translate={t}
          onClose={() => setRowEditor(undefined)}
          onSubmit={(operations, identityColumns) => {
            const action = rowEditor.mode === 'insert' ? 'insert' : 'edit'
            setRowEditor(undefined)
            void runEditOperation(action, operations, identityColumns)
          }} />
          : <Modal title={t('正在加载结果编辑器…')} onClose={() => setRowEditor(undefined)}>
            {resultEditChunk.error === undefined ? <div className="dc-muted" role="status">{t('正在加载结果编辑器…')}</div>
              : <div className="dc-error" role="alert">{t('结果编辑器加载失败：{message}', { message: resultEditChunk.error })}</div>}
          </Modal>
      )}
      {deletingRow !== undefined && supportedEditBinding !== undefined && canModifyResult && (
        LoadedRowDeleteDialog !== undefined ? <LoadedRowDeleteDialog
          key={`${result.resultId}:delete:${deletingRow}`}
          rows={rows} rowIndex={deletingRow} binding={supportedEditBinding}
          confirmedKey={confirmedKey} onConfirmKey={(columns) => setConfirmedKey([...columns])}
          translate={t}
          onClose={() => setDeletingRow(undefined)}
          onDelete={(operations, identityColumns) => {
            setDeletingRow(undefined)
            void runEditOperation('delete', operations, identityColumns)
          }} />
          : <Modal title={t('正在加载结果编辑器…')} onClose={() => setDeletingRow(undefined)}>
            {resultEditChunk.error === undefined ? <div className="dc-muted" role="status">{t('正在加载结果编辑器…')}</div>
              : <div className="dc-error" role="alert">{t('结果编辑器加载失败：{message}', { message: resultEditChunk.error })}</div>}
          </Modal>
      )}
      {dragGhost !== undefined && createPortal(
        <div ref={dragGhostRef} className="dc-grid-drag-ghost" data-dc-drag-ghost={dragGhost.kind} aria-hidden="true"
          style={{ width: dragGhost.width, height: dragGhost.height, transform: `translate3d(${dragGhost.x}px, ${dragGhost.y}px, 0)` }}>
          <div className="dc-grid-drag-ghost-surface">
            {dragGhost.kind === 'column'
              ? <>
                <div className="dc-grid-drag-ghost-head" style={{ height: dragGhost.headerHeight }}>
                  <span>{dragGhost.name}</span><span className="dc-grid-drag-ghost-type">{dragGhost.nativeType}</span>
                </div>
                {dragGhost.rows.map((row) => <div key={row.rowIndex} className="dc-grid-drag-ghost-cell" style={{ height: dragGhost.rowHeight }}>{row.text}</div>)}
              </>
              : dragGhost.cells.map((cell, index) => <div key={index} className={cx('dc-grid-drag-ghost-rowcell', cell.number === true && 'dc-grid-drag-ghost-number')}
                style={{ left: cell.left, width: cell.width }}>{cell.text}</div>)}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
