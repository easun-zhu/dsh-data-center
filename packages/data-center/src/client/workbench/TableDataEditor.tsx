/** Restored inline table editor over v2's batch edit preview/apply contract. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { CellValue, ColumnMetadata, ObjectDescription, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { compareCells, displayValue, parseEditText } from '@dsh-data-center/driver-sdk/cells'
import type { EditOperation, TableEditPreview, TargetRequest, TargetSnapshot } from '../../shared/types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { toUiError, type UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { ErrorCard } from './ErrorCard.tsx'
import { columnFactLines } from './cell-display.ts'
import { clearedCell, columnLockReason, editErrorText, featureReason, formatDuration, isSupported, moveCell, rowMatchesFilter, targetKey, type GridKey } from './helpers.ts'
import { errorText, Modal, ui } from './ui.tsx'
import { LiveDuration } from './live-duration.tsx'
import { OperationProgressLine } from './operation-progress.tsx'

const EDIT_ROWS = 200

interface WorkRow {
  readonly key: string
  readonly original?: readonly CellValue[]
  readonly values: readonly (CellValue | undefined)[]
  readonly deleted: boolean
}
interface CellEditor { readonly rowKey: string; readonly column: number; readonly text: string; readonly invalid?: boolean }

function cellEq(left: CellValue | undefined, right: CellValue | undefined): boolean {
  return left === right || (left !== undefined && right !== undefined && compareCells(left, right) === 0)
}
function cellText(cell: CellValue | undefined): string { return cell === undefined ? '' : cell.kind === 'null' ? 'NULL' : displayValue(cell) }
function inputText(cell: CellValue | undefined): string { return cell === undefined ? '' : cell.kind === 'null' ? 'NULL' : cell.kind === 'json' ? cell.raw : cell.kind === 'array' ? JSON.stringify(cell.value) : displayValue(cell) }

/**
 * The subset of a row that is safe in the optimistic `expected` map: only plain scalars from
 * columns whose logical type round-trips. Bytes, JSON, arrays, opaque cells and unclassified
 * columns stay out, because their display form is not a faithful bind value for every dialect.
 */
export function expectedCellValue(cell: CellValue | undefined, column: Pick<ColumnMetadata, 'logicalType'>): CellValue | undefined {
  if (cell === undefined) return undefined
  switch (column.logicalType) {
    case 'bool': case 'integer': case 'number': case 'decimal': case 'text':
    case 'date': case 'time': case 'timestamp': case 'timestamptz': case 'interval':
      break
    default:
      return undefined
  }
  switch (cell.kind) {
    case 'null': case 'bool': case 'number': case 'int64': case 'decimal': case 'text': case 'temporal':
      return cell
    default:
      return undefined
  }
}

export function TableDataEditor({ target, snapshot, description, authoring }: {
  readonly target: TargetRequest
  readonly snapshot: TargetSnapshot
  readonly description: ObjectDescription
  readonly authoring?: SqlAuthoringProfile
}): ReactNode {
  const { commands, stores } = useWorkbench()
  const prefs = useStoreSelector(stores.preferences.store, (state) => state.prefs)
  const [rows, setRows] = useState<readonly WorkRow[]>([])
  const [loading, setLoading] = useState(false)
  const [loadingStartedAt, setLoadingStartedAt] = useState<number>()
  const [reload, setReload] = useState(0)
  const [editor, setEditor] = useState<CellEditor>()
  const [longEditor, setLongEditor] = useState<CellEditor>()
  const [preview, setPreview] = useState<TableEditPreview>()
  const [confirmedKey, setConfirmedKey] = useState<readonly string[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<UiError>()
  const [notice, setNotice] = useState('')
  const [filter, setFilter] = useState('')
  const [activeCellKey, setActiveCellKey] = useState<string>()
  const nextInsert = useRef(0)
  const supported = isSupported(snapshot.capabilities, FEATURE_SLICES.edit.run)
  const targetId = targetKey(target)
  const refKey = JSON.stringify(description.ref)
  const implicitIdentity = description.rowIdentity.kind === 'primary-key' || description.rowIdentity.kind === 'rowid'
  // Only the Host's declared candidates: a client-side guess could widen what the database considers unique.
  const candidates = useMemo(() => description.rowIdentityCandidates ?? [], [description])
  const candidateSignature = JSON.stringify(candidates)
  const confirmedCandidate = confirmedKey === undefined ? undefined
    : candidates.find((candidate) => candidate.columns.length === confirmedKey.length && candidate.columns.every((name, index) => name === confirmedKey[index]))
  const identityColumns = implicitIdentity ? description.rowIdentity.columns : confirmedCandidate?.columns ?? []
  const identity = useMemo(() => new Set(identityColumns), [identityColumns.join('\u0000')])
  const hasIdentity = implicitIdentity || confirmedCandidate !== undefined
  const hasAnyIdentity = implicitIdentity || candidates.length > 0
  const indexes = useMemo(() => new Map(description.columns.map((column, index) => [column.name, index] as const)), [description])
  const editableIndexes = useMemo(() => description.columns.map((column, index) => ({ column, index }))
    .filter(({ column }) => column.editable && !column.generated && !column.identity && !identity.has(column.name) && column.logicalType !== 'unknown'), [description, identity])
  const editableSet = useMemo(() => new Set(editableIndexes.map(({ index }) => index)), [editableIndexes])
  /** Rows the quick filter leaves (loaded rows only); editing and deletion apply to the original array indexes. */
  const visibleRowIndexes = useMemo(() => rows.map((row, index) => index).filter((index) => rowMatchesFilter(rows[index]!.values, filter.trim().toLowerCase())), [rows, filter])
  /** Roving tabindex: exactly one editable cell is in the page tab order, and it must stay visible. */
  const firstEditableCellKey = useMemo(() => {
    if (!hasIdentity || editableIndexes.length === 0) return undefined
    for (const index of visibleRowIndexes) {
      const row = rows[index]
      if (row === undefined || row.deleted) continue
      return `${row.key}:${editableIndexes[0]!.index}`
    }
    return undefined
  }, [rows, visibleRowIndexes, editableIndexes, hasIdentity])
  const tabStopKey = useMemo(() => {
    if (activeCellKey === undefined) return firstEditableCellKey
    const separator = activeCellKey.lastIndexOf(':')
    if (separator < 0) return firstEditableCellKey
    const rowKey = activeCellKey.slice(0, separator)
    const column = Number(activeCellKey.slice(separator + 1))
    const visible = visibleRowIndexes.some((index) => rows[index]?.key === rowKey && rows[index]?.deleted !== true)
    return visible && hasIdentity && editableSet.has(column) ? activeCellKey : firstEditableCellKey
  }, [activeCellKey, firstEditableCellKey, visibleRowIndexes, rows, editableSet, hasIdentity])
  const columnLock = (column: ColumnMetadata): string | undefined => columnLockReason(column, { identityColumns, unlocked: hasIdentity })

  useEffect(() => {
    setConfirmedKey(undefined); setPreview(undefined); setEditor(undefined); setError(undefined); setNotice(''); setActiveCellKey(undefined)
  }, [refKey, candidateSignature])

  const loadTableRows = (signal: AbortSignal): Promise<readonly WorkRow[]> => commands.tableEdit.loadRows({
    target, object: description.ref, authoring: authoring!, maxRows: EDIT_ROWS, maxMb: prefs?.preferences.results.maxMb ?? 16,
    columns: description.columns.map((column) => column.name),
  }, signal).then((loaded) => loaded.map((row, index): WorkRow => ({ key: `r${index}`, original: [...row], values: [...row], deleted: false })))

  useEffect(() => {
    if (!supported || !hasAnyIdentity || authoring === undefined) return
    let cancelled = false
    const controller = new AbortController()
    setLoading(true); setLoadingStartedAt(Date.now()); setError(undefined); setPreview(undefined); setEditor(undefined)
    void loadTableRows(controller.signal).then((loaded) => {
        if (cancelled) return
        setRows(loaded)
      }).catch((cause) => { if (!cancelled) setError(toUiError(cause)) })
      .finally(() => { if (!cancelled) { setLoading(false); setLoadingStartedAt(undefined) } })
    return () => { cancelled = true; controller.abort() }
  }, [commands, targetId, refKey, reload, supported, hasAnyIdentity, authoring])

  if (!supported) return <div className="dc-muted" style={{ padding: 10 }}>{t('数据编辑不可用：{reason}', { reason: featureReason(snapshot.capabilities.features[FEATURE_SLICES.edit.run]) ?? t('未声明 data.edit') })}</div>
  if (authoring === undefined) return <div className="dc-muted" style={{ padding: 10 }}>{t('缺少 SQL 方言信息，无法读取表数据。')}</div>
  if (!hasAnyIdentity) return <div className="dc-muted" style={{ padding: 10 }} data-dc-edit-no-key="">{t('该对象没有主键、rowid 或非空唯一键，Host 已将其视为只读。表数据不会载入编辑网格。')}</div>

  const changedCells = rows.reduce((count, row) => row.original === undefined || row.deleted ? count : count + editableIndexes.filter(({ index }) => !cellEq(row.original![index], row.values[index])).length, 0)
  const deletedCount = rows.filter((row) => row.deleted).length
  const insertedCount = rows.filter((row) => row.original === undefined && !row.deleted).length
  const modified = changedCells > 0 || deletedCount > 0 || insertedCount > 0

  const mutate = (change: (current: readonly WorkRow[]) => readonly WorkRow[]): void => {
    setRows((current) => change(current)); setPreview(undefined); setError(undefined); setNotice('')
  }
  const keyOf = (original: readonly CellValue[]): Record<string, CellValue> | undefined => {
    const key: Record<string, CellValue> = {}
    for (const name of identityColumns) {
      const index = indexes.get(name); const cell = index === undefined ? undefined : original[index]
      if (cell === undefined || cell.kind === 'null') return undefined
      key[name] = cell
    }
    return key
  }
  /** The row exactly as it was read; Host adds it to WHERE so a row changed in between matches nothing. */
  const expectedOf = (original: readonly CellValue[]): Record<string, CellValue> => {
    const expected: Record<string, CellValue> = {}
    description.columns.forEach((column, index) => {
      const cell = expectedCellValue(original[index], column)
      if (cell !== undefined) expected[column.name] = cell
    })
    return expected
  }
  const operations = (): EditOperation[] | undefined => {
    const result: EditOperation[] = []
    for (const row of rows) {
      if (row.original === undefined) {
        if (row.deleted) continue
        const values: Record<string, CellValue> = {}
        for (const { column, index } of editableIndexes) { const cell = row.values[index]; if (cell !== undefined) values[column.name] = cell }
        if (Object.keys(values).length === 0) { setError({ code: 'client/validation', message: t('新增行至少需要填写一个可编辑列。') }); return undefined }
        result.push({ kind: 'insert', values }); continue
      }
      const key = keyOf(row.original)
      if (key === undefined) { setError({ code: 'client/validation', message: t('原始行的行标识为空，无法生成修改语句。') }); return undefined }
      if (row.deleted) { result.push({ kind: 'delete', key, expected: expectedOf(row.original) }); continue }
      const values: Record<string, CellValue> = {}
      for (const { column, index } of editableIndexes) { const cell = row.values[index]; if (cell !== undefined && !cellEq(row.original[index], cell)) values[column.name] = cell }
      if (Object.keys(values).length > 0) result.push({ kind: 'update', key, values, expected: expectedOf(row.original) })
    }
    return result
  }
  const previewChanges = async (): Promise<void> => {
    setError(undefined); setNotice(''); setPreview(undefined)
    const list = operations(); if (list === undefined) return
    if (list.length === 0) { setError({ code: 'client/validation', message: t('还没有任何更改。') }); return }
    setBusy(true)
    try {
      const batch = { target, object: description.ref, operations: list, ...(implicitIdentity ? {} : { confirmedKey: identityColumns }) }
      setPreview(await commands.tableEdit.previewBatch(batch))
    }
    catch (cause) {
      const uiError = toUiError(cause)
      setError(uiError)
      if (uiError.code.endsWith('row-key-required') || uiError.code.endsWith('row-key-invalid')) { setConfirmedKey(undefined); setPreview(undefined) }
    } finally { setBusy(false) }
  }
  const applyChanges = async (): Promise<void> => {
    if (preview === undefined) return
    const accepted = await stores.ui.confirm({ title: t('应用数据修改'), confirmLabel: t('应用修改'), cancelLabel: t('取消'), danger: true, lines: [t('这会实际修改数据库。'), t('应用仅在预览摘要匹配且同一 generation 时执行一次，是否继续？')] })
    if (!accepted) return
    setBusy(true); setError(undefined)
    const operationStartedAt = Date.now()
    const operationId = stores.ui.beginOperation(t('应用数据修改 · 执行日志'), '')
    const finishStep = (key: string, startedAt: number, status: 'completed' | 'failed' | 'cancelled', detail?: string): void => {
      stores.ui.finishOperationStep(operationId, key, { status, durationMs: Math.max(0, Date.now() - startedAt), ...(detail === undefined ? {} : { detail }) })
    }
    const modifyStartedAt = Date.now()
    stores.ui.addOperationStep(operationId, {
      key: 'modify', startedAt: modifyStartedAt,
      runningText: t('数据修改语句执行中…'), completedText: t('数据修改语句执行完成'),
      failedText: t('数据修改语句执行失败'), cancelledText: t('数据修改语句已取消'),
    })
    let result
    try {
      result = await commands.tableEdit.apply({ previewId: preview.previewId, digest: preview.digest })
    } catch (cause) {
      const uiError = toUiError(cause)
      finishStep('modify', modifyStartedAt, 'failed', uiError.message)
      stores.ui.finishOperation(operationId, 'failed')
      setError(uiError)
      if (uiError.code.endsWith('approval-stale') || uiError.code.endsWith('approval-required')) setPreview(undefined)
      // A conflict leaves the edits in place: the user compares with the fresh row and re-applies or discards.
      if (uiError.code.endsWith('edit-conflict')) { setPreview(undefined); setError({ ...uiError, message: t('{message} 点「刷新数据」查看最新行；当前修改仍保留，可重新预览或放弃。', { message: uiError.message }) }) }
      if (uiError.code.endsWith('row-key-required') || uiError.code.endsWith('row-key-invalid')) { setConfirmedKey(undefined); setPreview(undefined) }
      setBusy(false)
      return
    }
    const modifyDuration = Math.max(0, Date.now() - modifyStartedAt)
    const replayed = String(result.replayed)
    finishStep('modify', modifyStartedAt, 'completed', t('影响 {rows} 行（replayed={replayed}）', { rows: result.affectedRows, replayed }))
    setPreview(undefined); setEditor(undefined)
    const queryStartedAt = Date.now()
    stores.ui.addOperationStep(operationId, {
      key: 'query', startedAt: queryStartedAt,
      runningText: t('查询语句执行中（用于刷新表数据）…'), completedText: t('查询语句执行完成，表数据已刷新'),
      failedText: t('查询语句执行失败，表数据未刷新'), cancelledText: t('查询语句已取消，表数据未刷新'),
    })
    setLoading(true); setLoadingStartedAt(queryStartedAt)
    try {
      const loaded = await loadTableRows(new AbortController().signal)
      setRows(loaded)
      const queryDuration = Math.max(0, Date.now() - queryStartedAt)
      finishStep('query', queryStartedAt, 'completed')
      stores.ui.finishOperation(operationId, 'completed')
      const totalDuration = Math.max(0, Date.now() - operationStartedAt)
      stores.ui.notify(t('已应用数据修改，影响 {rows} 行（replayed={replayed}）；修改语句耗时 {modify}，查询耗时 {query}，总耗时 {total}，表数据已刷新。', {
        rows: result.affectedRows, replayed, modify: formatDuration(modifyDuration), query: formatDuration(queryDuration), total: formatDuration(totalDuration),
      }))
    } catch (cause) {
      const uiError = toUiError(cause)
      finishStep('query', queryStartedAt, 'failed', uiError.message)
      stores.ui.finishOperation(operationId, 'failed')
      setError(uiError)
    } finally {
      setBusy(false); setLoading(false); setLoadingStartedAt(undefined)
    }
  }
  const discard = (): void => {
    setRows((current) => current.filter((row) => row.original !== undefined).map((row) => ({ ...row, values: [...row.original!], deleted: false })))
    setPreview(undefined); setEditor(undefined); setError(undefined); setNotice('')
  }
  const commitEditor = (close = true): boolean => {
    if (editor === undefined) return true
    const column = description.columns[editor.column]
    if (column === undefined) { setEditor(undefined); return true }
    const parsed = parseEditText(editor.text, column)
    if (parsed === undefined) { setEditor({ ...editor, invalid: true }); setError({ code: 'client/validation', message: t('无法把输入解析为 {type}（列 {column}）。文本请直接输入；NULL 输入 NULL；JSON 需合法文档。', { type: column.logicalType, column: column.name }) }); return false }
    setRows((current) => current.map((row) => {
      if (row.key !== editor.rowKey) return row
      const values = [...row.values]; values[editor.column] = parsed
      return { ...row, values }
    }))
    setError(undefined); setPreview(undefined); setNotice('')
    if (close) setEditor(undefined)
    return true
  }
  const openLongEditor = (row: WorkRow, column: number): void => {
    setError(undefined)
    setLongEditor({ rowKey: row.key, column, text: inputText(row.values[column]) })
  }
  const commitLongEditor = (): void => {
    if (longEditor === undefined) return
    const column = description.columns[longEditor.column]
    if (column === undefined) { setLongEditor(undefined); return }
    const parsed = parseEditText(longEditor.text, column)
    if (parsed === undefined) { setLongEditor({ ...longEditor, invalid: true }); setError({ code: 'client/validation', message: t('无法把长值内容解析为 {type}（列 {column}）。', { type: column.logicalType, column: column.name }) }); return }
    setRows((current) => current.map((row) => {
      if (row.key !== longEditor.rowKey) return row
      const values = [...row.values]; values[longEditor.column] = parsed
      return { ...row, values }
    }))
    setLongEditor(undefined); setPreview(undefined); setError(undefined); setNotice('')
  }
  const addRow = (): void => {
    const key = `new-${nextInsert.current++}`
    mutate((current) => [...current, { key, values: description.columns.map(() => undefined), deleted: false }])
  }

  return (
    <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }} data-dc-object-edit="">
      <OperationProgressLine scope="object" />
      <div className="dc-muted">{t('每页最多载入 {rows} 行。双击可编辑单元格，修改 / 新增 / 删除会合并为一次预览，并在同一个 Host 事务中原子应用；无稳定行身份的列与生成列不会被当作可更新值。', { rows: EDIT_ROWS })}</div>
      {!implicitIdentity && confirmedCandidate === undefined && (
        <div data-dc-edit-key-required="" role="region" aria-label={t('确认行定位唯一键')} style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '6px 8px', border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-warn-primary, var(--dsw-alias-border-l3))', borderRadius: 6 }}>
          <span>{t('该表没有主键或 rowid。请先选择用于定位要修改 / 删除行的非空唯一键；确认前编辑网格只读：')}</span>
          {candidates.map((candidate) => (
            <button key={candidate.index} type="button" className="dc-btn" disabled={busy}
              onClick={() => { setConfirmedKey([...candidate.columns]); setPreview(undefined); setEditor(undefined); setError(undefined); setNotice('') }}
              data-dc-edit-confirm-key={candidate.columns.join(',')}>{t('使用唯一键 {index}（{columns}）', { index: candidate.index, columns: candidate.columns.join(', ') })}</button>
          ))}
        </div>
      )}
      {!implicitIdentity && confirmedCandidate !== undefined && (
        <div data-dc-edit-key-confirmed="" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span className="dc-muted">{t('当前行定位键：{index}（{columns}）', { index: confirmedCandidate.index, columns: confirmedCandidate.columns.join(', ') })}</span>
          <button type="button" className="dc-btn dc-btn-ghost" disabled={busy} onClick={() => { setConfirmedKey(undefined); setPreview(undefined); setEditor(undefined) }} data-dc-edit-change-key="">{t('更换定位键')}</button>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" className="dc-btn" disabled={busy || loading} onClick={() => setReload((value) => value + 1)} data-dc-edit-refresh="">{t('刷新数据')}</button>
        <button type="button" className="dc-btn" disabled={busy || loading || !hasIdentity} onClick={addRow} data-dc-edit-insert="">{t('新增行')}</button>
        <button type="button" className="dc-btn" disabled={busy || loading || !hasIdentity || !modified} onClick={discard} data-dc-edit-discard="">{t('放弃更改')}</button>
        <button type="button" className="dc-btn" disabled={busy || loading || !hasIdentity || !modified || editor !== undefined} onClick={() => void previewChanges()} data-dc-edit-preview="">{t('生成预览（不执行）')}</button>
        <span className="dc-muted" data-dc-edit-summary="">{loading
          ? <>{t('正在读取前 {rows} 行…', { rows: EDIT_ROWS })}{loadingStartedAt !== undefined && <> · {t('耗时')} <LiveDuration startedAt={loadingStartedAt} /></>}</>
          : t('已载入 {rows} 行 · 修改单元格 {changed} · 删除 {deleted} · 新增 {inserted}', { rows: rows.length, changed: changedCells, deleted: deletedCount, inserted: insertedCount })}</span>
        <input className="dc-input" style={{ width: 180, padding: '0 6px' }} placeholder={t('快速筛选已载入行…')} aria-label={t('快速筛选已载入行')} value={filter}
          onChange={(event) => setFilter(event.target.value)} data-dc-edit-filter="" />
        {filter !== '' && <span className="dc-muted" data-dc-edit-filter-count="">{t('匹配 {matched} / {total} 行', { matched: visibleRowIndexes.length, total: rows.length })}</span>}
      </div>
      {error !== undefined && (editErrorText(error) ?? undefined) !== undefined
        ? <div className="dc-error" role="alert" data-dc-edit-error="">{editErrorText(error)}</div>
        : <ErrorCard error={error} testId="data-dc-edit-error" />}
      {notice !== '' && <div className="dc-ok" role="status" data-dc-edit-notice="">{notice}</div>}
      {loading && rows.length === 0 ? <div className="dc-muted" style={{ padding: 10 }} data-dc-edit-loading="">{t('正在读取表数据…')}{loadingStartedAt !== undefined && <> · {t('耗时')} <LiveDuration startedAt={loadingStartedAt} /></>}</div> : (
        <div style={{ overflow: 'auto', border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-edit-grid="">
          <table className="dc-table dc-mono" style={{ width: 'max-content', minWidth: '100%' }}>
            <thead><tr><th className="dc-th">#</th>{description.columns.map((column) => {
              const lock = columnLock(column)
              return <th key={column.name} className="dc-th" title={`${column.logicalType} / ${column.nativeType}${lock === undefined ? '' : ` · ${lock}`}${columnFactLines(column).length === 0 ? '' : `\n${columnFactLines(column).join('\n')}`}`}>{column.name}<span className="dc-muted" style={{ marginLeft: 4, fontWeight: 400 }}>{column.logicalType}</span>{lock !== undefined && <span aria-label={t('不可编辑：{reason}', { reason: lock })} title={lock} data-dc-edit-lock={column.name} style={{ marginLeft: 4 }}>🔒</span>}</th>
            })}</tr></thead>
            <tbody>
              {visibleRowIndexes.map((rowIndex) => {
                const row = rows[rowIndex]!
                const inserted = row.original === undefined
                const state = row.deleted ? 'deleted' : inserted ? 'inserted' : 'existing'
                return (
                  <tr key={row.key} data-dc-edit-row={row.key} data-dc-edit-row-state={state} style={row.deleted ? { color: 'var(--dsw-alias-label-tertiary)', textDecoration: 'line-through' } : inserted ? { background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent)' } : undefined}>
                    <td className="dc-td" style={{ whiteSpace: 'nowrap' }}>
                      <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px', color: row.deleted ? 'var(--dsw-alias-state-error-primary)' : undefined }} disabled={busy || !hasIdentity}
                        title={row.deleted ? t('撤销删除') : inserted ? t('移除待插入行') : t('标记为删除')} aria-label={row.deleted ? t('撤销删除第 {row} 行', { row: rowIndex + 1 }) : inserted ? t('移除待插入的第 {row} 行', { row: rowIndex + 1 }) : t('标记删除第 {row} 行', { row: rowIndex + 1 })}
                        onClick={() => mutate((current) => inserted ? current.filter((candidate) => candidate.key !== row.key) : current.map((candidate) => candidate.key === row.key ? { ...candidate, deleted: !candidate.deleted } : candidate))}
                        data-dc-edit-delete-toggle="">{row.deleted ? t('撤销') : inserted ? t('移除') : t('删除')}</button>
                    </td>
                    {description.columns.map((column, columnIndex) => {
                      const cell = row.values[columnIndex]
                      const canEdit = hasIdentity && editableIndexes.some((candidate) => candidate.index === columnIndex) && !row.deleted
                      const editing = editor?.rowKey === row.key && editor.column === columnIndex
                      const changed = !inserted && !cellEq(row.original?.[columnIndex], cell)
                      const cellKey = `${row.key}:${columnIndex}`
                      return (
                        <td key={column.name} className="dc-td" data-dc-edit-cell={column.name} data-dc-edit-changed={changed ? '' : undefined} data-dc-null={cell?.kind === 'null' ? '' : undefined}
                          title={canEdit && !editing ? (changed ? t('已修改；双击或 Enter 继续编辑，Delete 清空') : t('双击或 Enter 编辑，Delete 清空')) : columnLock(column)}
                          onDoubleClick={(event) => { if (event.target !== event.currentTarget || !canEdit || busy) return; setActiveCellKey(cellKey); setError(undefined); setEditor({ rowKey: row.key, column: columnIndex, text: inputText(cell) }) }}
                          onFocus={(event) => { if (event.target === event.currentTarget) setActiveCellKey(cellKey) }}
                          tabIndex={canEdit && cellKey === tabStopKey ? 0 : -1}
                          data-dc-edit-cell-key={cellKey}
                          onKeyDown={(event) => {
                            // Nested buttons / editors own their keyboard: only the cell itself drives grid shortcuts.
                            if (event.target !== event.currentTarget || editing || !canEdit || busy) return
                            const key = event.key
                            if (key === 'Enter' || key === 'F2') { event.preventDefault(); setActiveCellKey(cellKey); setError(undefined); setEditor({ rowKey: row.key, column: columnIndex, text: inputText(cell) }); return }
                            if (key === 'Delete' || key === 'Backspace') { event.preventDefault(); const cleared = clearedCell(column); if (cleared !== undefined) mutate((current) => current.map((candidate) => candidate.key === row.key ? { ...candidate, values: candidate.values.map((value, at) => at === columnIndex ? cleared : value) } : candidate)); return }
                            // Tab is intentionally left to the browser so keyboard users can move out of the grid.
                            const nav: GridKey | undefined = key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown' ? key : undefined
                            if (nav === undefined) return
                            // Navigation walks the editable cells of the rows the filter left visible.
                            const stops = visibleRowIndexes.map((index) => description.columns.map((_, at) => hasIdentity && editableSet.has(at) && !(rows[index]?.deleted ?? false)))
                            // moveCell indexes the visible list, so translate the source row index first.
                            const at = visibleRowIndexes.indexOf(rowIndex)
                            const target = moveCell(stops, at, columnIndex, nav, event.shiftKey)
                            if (target === undefined) return
                            event.preventDefault()
                            const targetRow = rows[visibleRowIndexes[target.row]!]
                            if (targetRow === undefined) return
                            const targetKey = `${targetRow.key}:${target.column}`
                            setActiveCellKey(targetKey)
                            const element = event.currentTarget.closest('[data-dc-edit-grid]')?.querySelector(`[data-dc-edit-cell-key="${targetKey}"]`) as HTMLElement | null
                            element?.focus()
                          }}
                          style={{ minWidth: 100, maxWidth: 340, whiteSpace: 'nowrap', background: changed ? 'var(--dsw-alias-interactive-bg-active)' : undefined, cursor: canEdit ? 'text' : undefined }}>
                          {editing ? (
                            <input className="dc-input dc-mono" autoFocus value={editor.text} aria-label={t('编辑 {column} 第 {row} 行', { column: column.name, row: rowIndex + 1 })} aria-invalid={editor.invalid === true || undefined}
                              onChange={(event) => setEditor({ ...editor, text: event.target.value, invalid: false })}
                              onBlur={() => { if (!commitEditor(true)) setEditor(undefined) }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') { event.preventDefault(); commitEditor(true) }
                                else if (event.key === 'Escape') { event.preventDefault(); setEditor(undefined); setError(undefined) }
                              }}
                              style={{ width: '100%', boxSizing: 'border-box', height: 24 }} data-dc-edit-input={column.name} />
                          ) : cellText(cell)}
                          {canEdit && !editing && <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px', marginLeft: 6, opacity: 0.65 }}
                            title={t('打开长值编辑器（多行文本 / 完整 JSON）')} aria-label={t('编辑 {column} 第 {row} 行的长值', { column: column.name, row: rowIndex + 1 })}
                            onMouseDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); openLongEditor(row, columnIndex) }} data-dc-edit-long-open={column.name}>…</button>}
                        </td>
                      )
                    })}
                  </tr>
                )
              })}
              {!loading && rows.length === 0 && <tr><td className="dc-td dc-muted" colSpan={description.columns.length + 1}>{t('表中没有返回行；可以点「新增行」，或刷新数据。')}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {preview !== undefined && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-dc-edit-preview-panel="">
          <div className="dc-muted">{t('批量预览摘要 {digest}… · {count} 条语句 · 过期 {expires}', { digest: preview.digest.slice(0, 16), count: preview.statements.length, expires: new Date(preview.expiresAt).toLocaleTimeString() })}</div>
          {preview.statements.map((statement, index) => <div key={index} data-dc-edit-preview-statement={index} style={{ borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', paddingTop: 4 }}><strong>{statement.summary}</strong><pre className="dc-ddl">{statement.preview}</pre></div>)}
          <div><button type="button" className="dc-btn dc-btn-primary" disabled={busy} onClick={() => void applyChanges()} data-dc-edit-apply="">{t('确认应用（一次提交）')}</button></div>
        </div>
      )}
      {longEditor !== undefined && description.columns[longEditor.column] !== undefined && (
        <Modal title={t('编辑长值：{column}', { column: description.columns[longEditor.column]!.name })} onClose={() => { setLongEditor(undefined); setError(undefined) }} wide>
          <div className="dc-muted">{t('在完整宽度中编辑多行文本或格式化 JSON。保存后仍只会进入待提交更改，需再点“生成预览”并确认应用。')}</div>
          <textarea className="dc-input dc-mono" autoFocus rows={14} spellCheck={false} aria-label={t('{column} 的长值', { column: description.columns[longEditor.column]!.name })} aria-invalid={longEditor.invalid === true || undefined}
            data-dc-edit-long-input="" value={longEditor.text} onChange={(event) => setLongEditor({ ...longEditor, text: event.target.value, invalid: false })}
            onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); commitLongEditor() } }}
            style={{ width: '100%', boxSizing: 'border-box', minHeight: 220, resize: 'vertical', whiteSpace: 'pre-wrap' }} />
          <div className="dc-muted">{description.columns[longEditor.column]!.logicalType} / {description.columns[longEditor.column]!.nativeType} · {t('{count} 字符', { count: longEditor.text.length })} · {t('Ctrl/Cmd+Enter 确认')}</div>
          {longEditor.invalid === true && error !== undefined && <div className="dc-error" role="alert">{errorText(error)}</div>}
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 6 }}>
            <button type="button" className="dc-btn" onClick={() => { setLongEditor(undefined); setError(undefined) }}>{t('取消')}</button>
            <button type="button" className="dc-btn dc-btn-primary" onClick={commitLongEditor} data-dc-edit-long-save="">{t('保存到待提交更改')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}
