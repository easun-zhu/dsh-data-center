/**
 * Single-row result editor: the current-row modal edits one existing row or builds one INSERT.
 * Nothing is kept as a whole-result draft, so a result with thousands of rows never mounts an
 * editable copy of the grid. Each Save previews and applies exactly one operation.
 */
import { useMemo, useState, type ReactNode } from 'react'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { displayValue, isTruncatedCell, parseEditText } from '@dsh-data-center/driver-sdk/cells'
import type { ResultSetInfo, TargetRequest } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import type { TableEditCommands } from '../commands/table-edit.ts'
import type { UiStore } from '../store/uiStore.ts'
import { clipText, columnDescription, truncatedNotice } from './cell-display.ts'
import { ConfirmDialog, cx, Modal } from './ui.tsx'
import {
  addResultInsert, buildResultEditOperations, emptyResultEditDraft, identityCandidates, identityColumnsOf,
  isResultEditColumnInsertable, isResultEditColumnWritable, originalValuesOf, resultCellEquals, resultEditColumns,
  resultRowKey, setExistingResultCell, setResultInsertCell, toggleResultRowDeleted, type ResultEditValue, type SupportedResultEditBinding,
} from './result-edit.ts'

export type ResultRowEditorRequest =
  | { readonly mode: 'edit'; readonly rowIndex: number }
  | { readonly mode: 'insert' }

const ROW_EDIT_VALUE_LIMIT = 32_768
const wrapCell = { verticalAlign: 'top', whiteSpace: 'normal', overflowWrap: 'anywhere' } as const

interface RowField {
  readonly id: string
  readonly workingKey: string
  readonly column: ColumnMetadata
  readonly tableColumn?: ColumnMetadata
  readonly initial: ResultEditValue
  readonly editable: boolean
  readonly comment: string
}

interface ActiveEditor {
  readonly fieldId: string
  readonly text: string
  readonly invalid?: boolean
}

type WorkingValues = Readonly<Record<string, ResultEditValue>>

function inputText(value: ResultEditValue): string {
  return value === undefined ? '' : displayValue(value)
}

function parsedFieldValue(field: RowField, text: string, mode: ResultRowEditorRequest['mode']): { readonly ok: true; readonly value: ResultEditValue } | { readonly ok: false } {
  if (field.tableColumn === undefined) return { ok: false }
  const parsed = parseEditText(text, field.tableColumn)
  if (parsed === undefined) {
    // A blank new-row field means "omit this column and use its database default".
    return mode === 'insert' ? { ok: true, value: undefined } : { ok: false }
  }
  return { ok: true, value: parsed }
}

export function ResultRowEditor({
  result, rows, binding, request, confirmedKey, onConfirmKey, tableEdit, ui, translate: t, onClose, onSaved,
}: {
  readonly result: ResultSetInfo
  readonly rows: readonly (readonly CellValue[])[]
  readonly binding: SupportedResultEditBinding
  readonly request: ResultRowEditorRequest
  readonly confirmedKey?: readonly string[]
  onConfirmKey(columns: readonly string[]): void
  readonly tableEdit: TableEditCommands
  readonly ui: Pick<UiStore, 'confirm'>
  readonly translate: (key: string, params?: Readonly<Record<string, unknown>>) => string
  onClose(): void
  onSaved(affectedRows: number): void
}): ReactNode {
  const [working, setWorking] = useState<WorkingValues>({})
  const [editor, setEditor] = useState<ActiveEditor>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<UiError>()

  const descriptionColumns = useMemo(() => resultEditColumns(binding), [binding])
  const mappingByResult = useMemo(() => new Map(binding.columns.map((mapping) => [mapping.resultIndex, mapping])), [binding])
  const choices = useMemo(() => identityCandidates(binding), [binding])
  const identityColumns = useMemo(() => identityColumnsOf(binding, confirmedKey), [binding, confirmedKey])
  const identitySet = useMemo(() => new Set(identityColumns ?? []), [identityColumns])
  const writableColumns = useMemo(() => new Set(binding.description.columns
    .filter((column) => isResultEditColumnWritable(column, identitySet) && binding.columns.some((mapping) => mapping.columnName === column.name))
    .map((column) => column.name)), [binding, identitySet])
  const insertableColumns = useMemo(() => new Set(binding.description.columns
    .filter((column) => isResultEditColumnInsertable(column))
    .map((column) => column.name)), [binding])
  const originalRow = request.mode === 'edit' ? rows[request.rowIndex] : undefined
  const original = useMemo(() => originalRow === undefined ? undefined : originalValuesOf(binding, originalRow), [binding, originalRow])
  const rowKey = original !== undefined && identityColumns !== undefined ? resultRowKey(original, identityColumns) : undefined
  const canOperate = request.mode === 'insert' || (identityColumns !== undefined && rowKey !== undefined)

  const fields = useMemo<readonly RowField[]>(() => {
    if (request.mode === 'insert') {
      return binding.description.columns.map((column) => ({
        id: `table:${column.name}`,
        workingKey: column.name,
        column,
        tableColumn: column,
        initial: undefined,
        editable: insertableColumns.has(column.name),
        comment: columnDescription(column).comment ?? '',
      }))
    }
    return result.columns.map((column, index) => {
      const mapping = mappingByResult.get(index)
      const tableColumn = mapping === undefined ? undefined : descriptionColumns.get(mapping.columnName)
      const originalCell: ResultEditValue = tableColumn === undefined
        ? (originalRow?.[index] ?? { kind: 'null' })
        : original?.[tableColumn.name]
      const incomplete = originalCell !== undefined && isTruncatedCell(originalCell)
      return {
        id: `result:${index}`,
        workingKey: tableColumn?.name ?? `#${index}`,
        column,
        ...(tableColumn === undefined ? {} : { tableColumn }),
        initial: originalCell,
        editable: canOperate && tableColumn !== undefined && writableColumns.has(tableColumn.name) && !incomplete,
        comment: (tableColumn === undefined ? undefined : columnDescription(tableColumn).comment) ?? columnDescription(column).comment ?? '',
      }
    })
  }, [binding.description.columns, canOperate, descriptionColumns, insertableColumns, mappingByResult, original, originalRow, request.mode, result.columns, writableColumns])

  const valueFor = (field: RowField, source: WorkingValues = working): ResultEditValue =>
    Object.prototype.hasOwnProperty.call(source, field.workingKey) ? source[field.workingKey] : field.initial

  const withValue = (source: WorkingValues, field: RowField, value: ResultEditValue): WorkingValues => {
    const next = { ...source }
    if (value === undefined) delete next[field.workingKey]
    else if (request.mode === 'edit' && resultCellEquals(value, field.initial)) delete next[field.workingKey]
    else next[field.workingKey] = value
    return next
  }

  const reportInvalid = (field: RowField, active: ActiveEditor): void => {
    const column = field.tableColumn
    setEditor({ ...active, invalid: true })
    setError({
      code: 'client/validation',
      message: t('无法把输入解析为 {type}（列 {column}）。文本请直接输入；NULL 输入 NULL；JSON 需合法文档。', {
        type: column?.logicalType ?? 'unknown', column: field.column.name,
      }),
    })
  }

  const resolveEditor = (source: WorkingValues): { readonly ok: true; readonly values: WorkingValues } | { readonly ok: false } => {
    if (editor === undefined) return { ok: true, values: source }
    const field = fields.find((candidate) => candidate.id === editor.fieldId)
    if (field === undefined) {
      setEditor(undefined)
      return { ok: true, values: source }
    }
    const parsed = parsedFieldValue(field, editor.text, request.mode)
    if (!parsed.ok) {
      reportInvalid(field, editor)
      return { ok: false }
    }
    const values = withValue(source, field, parsed.value)
    setWorking(values)
    setError(undefined)
    return { ok: true, values }
  }

  const commitEditor = (close: boolean): boolean => {
    if (editor === undefined) return true
    const resolved = resolveEditor(working)
    if (!resolved.ok) return false
    if (close) setEditor(undefined)
    return true
  }

  const startEdit = (field: RowField): void => {
    if (!field.editable || busy) return
    if (editor?.fieldId === field.id) return
    let base = working
    if (editor !== undefined) {
      const resolved = resolveEditor(working)
      if (!resolved.ok) return
      base = resolved.values
    }
    setError(undefined)
    setEditor({ fieldId: field.id, text: inputText(valueFor(field, base)) })
  }

  const cancelEdit = (): void => {
    setEditor(undefined)
    setError(undefined)
  }

  const chooseIdentity = (columns: readonly string[]): void => {
    if (busy) return
    onConfirmKey(columns)
    setWorking({})
    setEditor(undefined)
    setError(undefined)
  }

  const requestClose = async (): Promise<void> => {
    if (busy) return
    if (Object.keys(working).length > 0 || editor !== undefined) {
      const accepted = await ui.confirm({
        title: t('放弃结果集修改'),
        confirmLabel: t('放弃并关闭'),
        cancelLabel: t('继续编辑'),
        danger: true,
        lines: [t('还有未保存的修改，关闭后将全部丢失。')],
      })
      if (!accepted) return
    }
    onClose()
  }

  const buildOperations = (values: WorkingValues) => {
    if (request.mode === 'insert') {
      const added = addResultInsert(emptyResultEditDraft())
      let draft = added.draft
      for (const field of fields) {
        if (field.tableColumn === undefined || !Object.prototype.hasOwnProperty.call(values, field.workingKey)) continue
        draft = setResultInsertCell(draft, added.id, field.tableColumn.name, values[field.workingKey], insertableColumns)
      }
      return buildResultEditOperations(binding, draft, [])
    }
    if (original === undefined || identityColumns === undefined || rowKey === undefined) return { ok: false as const, reason: 'missing-key' as const }
    let draft = emptyResultEditDraft(identityColumns)
    for (const field of fields) {
      if (field.tableColumn === undefined || !Object.prototype.hasOwnProperty.call(values, field.workingKey)) continue
      draft = setExistingResultCell(draft, rowKey, original, field.tableColumn.name, values[field.workingKey], writableColumns)
    }
    return buildResultEditOperations(binding, draft, identityColumns)
  }

  const save = async (): Promise<void> => {
    if (busy || !canOperate) return
    const resolved = resolveEditor(working)
    if (!resolved.ok) return
    setEditor(undefined)
    if (Object.keys(resolved.values).length === 0) {
      setError({ code: 'client/validation', message: request.mode === 'insert' ? t('新增行至少需要填写一个可编辑列。') : t('还没有任何更改。') })
      return
    }
    const built = buildOperations(resolved.values)
    if (!built.ok) {
      setError({
        code: 'client/validation',
        message: built.reason === 'empty-insert' ? t('新增行至少需要填写一个可编辑列。')
          : built.reason === 'missing-key' ? t('行的定位键为空、已截断或不可比较，无法安全保存。')
            : t('还没有任何更改。'),
      })
      return
    }
    const target: TargetRequest = {
      connectionId: result.scope.connectionId, expectedRevision: result.scope.connectionRevision, namespace: result.scope.namespace,
    }
    setBusy(true)
    setError(undefined)
    try {
      const preview = await tableEdit.previewBatch({
        target,
        object: binding.object,
        operations: [...built.operations],
        ...(request.mode === 'edit' && binding.requiresIdentityConfirmation && identityColumns !== undefined
          ? { confirmedKey: [...identityColumns] } : {}),
      })
      const applied = await tableEdit.apply({ previewId: preview.previewId, digest: preview.digest })
      onSaved(applied.affectedRows)
    } catch (cause) {
      setError(toUiError(cause))
    } finally {
      setBusy(false)
    }
  }

  const title = request.mode === 'edit'
    ? t('编辑当前行：第 {row} 行', { row: request.rowIndex + 1 })
    : t('新增一行 · {table}', { table: binding.object.name })
  const modified = Object.keys(working).length > 0
  const saveDisabled = busy || !canOperate || (!modified && editor === undefined)

  return (
    <Modal title={title} width={1080} onClose={() => { void requestClose() }} testId="row-editor">
      <div
        style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
        data-dc-row-editor=""
        data-dc-row-editor-mode={request.mode}
      >
        <div className="dc-muted" style={{ lineHeight: 1.55 }} data-dc-row-editor-hint="">
          {request.mode === 'edit'
            ? t('双击“值”列的字段即可编辑；NULL 请输入 NULL；保存时只提交修改的字段。')
            : t('双击“值”列的字段填写内容；未填写的字段使用数据库默认值。')}
        </div>
        {request.mode === 'edit' && binding.requiresIdentityConfirmation && identityColumns === undefined && (
          <div
            data-dc-result-edit-key-required=""
            style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '6px 8px', border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-warn-primary)', borderRadius: 6 }}
          >
            <span>{t('该表没有主键或可信 rowid，请选择用于定位行的一组非空唯一键：')}</span>
            {choices.map((candidate) => (
              <button key={candidate.index} type="button" className="dc-btn" disabled={busy} onClick={() => chooseIdentity(candidate.columns)} data-dc-result-edit-key={candidate.columns.join(',')}>
                {t('使用唯一键 {columns}', { columns: candidate.columns.join(', ') })}
              </button>
            ))}
          </div>
        )}
        {request.mode === 'edit' && binding.requiresIdentityConfirmation && identityColumns !== undefined && (
          <div className="dc-muted" data-dc-result-edit-key={identityColumns.join(',')}>
            {t('当前行定位键：{columns}', { columns: identityColumns.join(', ') })}
          </div>
        )}
        {request.mode === 'edit' && identityColumns !== undefined && rowKey === undefined && (
          <div className="dc-error" role="alert" data-dc-result-edit-unlocatable="">
            {t('该行的定位键为空、已截断或不可比较，无法编辑或删除。')}
          </div>
        )}
        {error !== undefined && <div className="dc-error" role="alert" data-dc-result-edit-error="">[{error.code}] {error.message}</div>}
        <div
          className="dc-box"
          style={{
            maxHeight: 'max(160px, min(64vh, calc(100vh - 220px)))',
            overflow: 'auto',
            overscrollBehavior: 'contain',
            scrollbarGutter: 'stable',
          }}
          data-dc-row-editor-scroll=""
        >
          <table className="dc-table" style={{ width: '100%', tableLayout: 'fixed' }} data-dc-row-editor-table="">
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
              {fields.map((field) => {
                const value = valueFor(field)
                const active = editor?.fieldId === field.id
                const raw = value === undefined ? '' : displayValue(value)
                const shown = clipText(raw, ROW_EDIT_VALUE_LIMIT)
                const cut = value === undefined ? undefined : truncatedNotice(value)
                const changed = Object.prototype.hasOwnProperty.call(working, field.workingKey)
                const valueTitle = field.editable
                  ? request.mode === 'insert' ? t('双击或按 Enter 编辑；留空使用默认值') : t('双击或按 Enter 编辑；NULL 输入 NULL')
                  : field.tableColumn === undefined ? t('未映射到真实表列') : t('该字段只读')
                return (
                  <tr key={field.id} data-dc-row-editor-field={field.column.name} data-dc-row-editor-editable={field.editable ? '' : undefined}>
                    <td className="dc-td dc-mono" style={{ ...wrapCell, fontWeight: 600 }}>
                      {field.column.name}
                      <div className="dc-muted" style={{ fontSize: 11, fontWeight: 400 }}>{field.tableColumn?.nativeType ?? field.column.nativeType}</div>
                    </td>
                    <td
                      className={cx('dc-td dc-mono', (value?.kind === 'null' || (value === undefined && request.mode === 'insert')) && 'dc-muted')}
                      style={{ ...wrapCell, cursor: field.editable ? 'text' : undefined }}
                      title={active ? undefined : valueTitle}
                      data-dc-row-editor-value=""
                      data-dc-row-editor-changed={changed ? '' : undefined}
                      tabIndex={field.editable && !active ? 0 : -1}
                      onDoubleClick={() => startEdit(field)}
                      onKeyDown={(event) => {
                        if (event.target === event.currentTarget && field.editable && !active && (event.key === 'Enter' || event.key === 'F2')) {
                          event.preventDefault()
                          startEdit(field)
                        }
                      }}
                    >
                      {active && editor !== undefined ? (
                        <input
                          className="dc-input dc-mono"
                          autoFocus
                          value={editor.text}
                          disabled={busy}
                          aria-invalid={editor.invalid === true || undefined}
                          aria-label={t('编辑 {column}', { column: field.column.name })}
                          data-dc-row-editor-input=""
                          style={{ width: '100%', minWidth: 84, height: 26, boxSizing: 'border-box' }}
                          onChange={(event) => setEditor({ fieldId: field.id, text: event.target.value, invalid: false })}
                          onBlur={() => { commitEditor(true) }}
                          onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) return
                            if (event.key === 'Enter') { event.preventDefault(); commitEditor(true) }
                            else if (event.key === 'Escape') { event.preventDefault(); cancelEdit() }
                          }}
                        />
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          {value === undefined
                            ? <span className="dc-muted" data-dc-row-editor-default="">{t('默认')}</span>
                            : <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{raw === '' ? "''" : shown.text}</span>}
                          {cut !== undefined && <span className="dc-warn">{cut}</span>}
                          {shown.clipped && (
                            <span className="dc-muted">
                              {t('仅显示前 {shown} / {total} 字符；双击可编辑完整值。', { shown: Math.min(raw.length, ROW_EDIT_VALUE_LIMIT), total: raw.length })}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="dc-td" style={wrapCell}>
                      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} data-dc-row-editor-description="">{field.comment}</div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
          <button type="button" className="dc-btn" disabled={busy} onClick={() => { void requestClose() }} data-dc-result-row-close="">{t('关闭')}</button>
          <button type="button" className="dc-btn dc-btn-primary" disabled={saveDisabled} onClick={() => { void save() }} data-dc-result-row-save="">
            {busy ? t('保存中…') : t('保存')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

/** Secondary confirmation for deleting one currently fetched row; the chunk owns the edit rules. */
export function ResultRowDeleteDialog({
  result, rows, rowIndex, binding, confirmedKey, onConfirmKey, tableEdit, translate: t, onClose, onSaved,
}: {
  readonly result: ResultSetInfo
  readonly rows: readonly (readonly CellValue[])[]
  readonly rowIndex: number
  readonly binding: SupportedResultEditBinding
  readonly confirmedKey?: readonly string[]
  onConfirmKey(columns: readonly string[]): void
  readonly tableEdit: TableEditCommands
  readonly translate: (key: string, params?: Readonly<Record<string, unknown>>) => string
  onClose(): void
  onSaved(affectedRows: number): void
}): ReactNode {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<UiError>()
  const choices = useMemo(() => identityCandidates(binding), [binding])
  const identityColumns = useMemo(() => identityColumnsOf(binding, confirmedKey), [binding, confirmedKey])
  const originalRow = rows[rowIndex]
  const original = originalRow === undefined ? undefined : originalValuesOf(binding, originalRow)
  const rowKey = original === undefined || identityColumns === undefined ? undefined : resultRowKey(original, identityColumns)
  const canConfirm = original !== undefined && identityColumns !== undefined && rowKey !== undefined && !busy

  const confirmDelete = async (): Promise<void> => {
    if (!canConfirm || original === undefined || identityColumns === undefined || rowKey === undefined) return
    const identitySet = new Set(identityColumns)
    const writable = new Set(binding.description.columns
      .filter((column) => isResultEditColumnWritable(column, identitySet) && binding.columns.some((mapping) => mapping.columnName === column.name))
      .map((column) => column.name))
    const draft = toggleResultRowDeleted(emptyResultEditDraft(confirmedKey), rowKey, original, writable)
    const built = buildResultEditOperations(binding, draft, identityColumns)
    if (!built.ok) {
      setError({ code: 'client/validation', message: t('行的定位键为空、已截断或不可比较，无法安全保存。') })
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const target: TargetRequest = {
        connectionId: result.scope.connectionId, expectedRevision: result.scope.connectionRevision, namespace: result.scope.namespace,
      }
      const preview = await tableEdit.previewBatch({
        target,
        object: binding.object,
        operations: [...built.operations],
        ...(binding.requiresIdentityConfirmation ? { confirmedKey: [...identityColumns] } : {}),
      })
      const applied = await tableEdit.apply({ previewId: preview.previewId, digest: preview.digest })
      onSaved(applied.affectedRows)
    } catch (cause) {
      setError(toUiError(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ConfirmDialog
      title={t('删除当前行：第 {row} 行', { row: rowIndex + 1 })}
      confirmLabel={t('删除')}
      cancelLabel={t('取消')}
      danger
      busy={busy}
      confirmDisabled={identityColumns === undefined || rowKey === undefined}
      onConfirm={() => { void confirmDelete() }}
      onCancel={() => { if (!busy) onClose() }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-dc-row-delete-confirm="">
        <div>{t('确认删除表 {table} 的第 {row} 行？', { table: binding.object.name, row: rowIndex + 1 })}</div>
        <div className="dc-muted">{t('删除会立即写入数据库，且不可撤销。')}</div>
        {binding.requiresIdentityConfirmation && identityColumns === undefined && (
          <div data-dc-result-edit-key-required="" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span>{t('该表没有主键或可信 rowid，请先选择用于定位行的唯一键：')}</span>
            {choices.map((candidate) => (
              <button key={candidate.index} type="button" className="dc-btn" disabled={busy} onClick={() => onConfirmKey([...candidate.columns])} data-dc-result-edit-key={candidate.columns.join(',')}>
                {t('使用唯一键 {columns}', { columns: candidate.columns.join(', ') })}
              </button>
            ))}
          </div>
        )}
        {identityColumns !== undefined && (
          <div className="dc-muted">{t('当前行定位键：{columns}', { columns: identityColumns.join(', ') })}</div>
        )}
        {identityColumns !== undefined && rowKey === undefined && (
          <div className="dc-error">{t('该行的定位键为空、已截断或不可比较，无法编辑或删除。')}</div>
        )}
        {error !== undefined && <div className="dc-error" role="alert" data-dc-row-delete-error="">[{error.code}] {error.message}</div>}
      </div>
    </ConfirmDialog>
  )
}
