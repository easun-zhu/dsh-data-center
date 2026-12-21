/** Connection pane restored to the old workbench shape: header actions, search, list, resize/collapse rail. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { JsonObject, JsonValue, LocalizedText, ObjectInfo, ProductManifest, SecretSlotSpec } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionColor, ConnectionId, ConnectionSaveInput, ConnectionTestResult, ConnectionView, ConnectionsExport, SecretBinding } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { useWorkbench } from './bridge.ts'
import { defaultOptions, isSupported, localized, manifestFor, productLabelOf, targetFromConnection, targetKey } from './helpers.ts'
import { ConfirmDialog, cx, EnvTag, errorText, Modal, Splitter, SPLITTER_STEP, ui } from './ui.tsx'
import { connectionTarget, provideConnectionDialogHooks } from './context-menu.ts'

const COLORS: readonly { readonly id: ConnectionColor; readonly label: string; readonly title: string }[] = [
  { id: 'business', label: '蓝', title: '蓝' }, { id: 'success', label: '绿', title: '绿' }, { id: 'warn', label: '琥珀', title: '琥珀' },
  { id: 'error', label: '红', title: '红' }, { id: 'neutral', label: '无', title: '无' },
]

function widthOf(raw: string | undefined): number { const n = Number(raw); return Number.isFinite(n) && raw !== undefined && raw !== '' ? Math.min(560, Math.max(160, Math.round(n))) : 240 }
function fieldText(label: LocalizedText | undefined): string { return localized(label, 'zh') }
function optionText(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}
function objectKindGlyph(kind: string): string {
  return kind === 'table' ? 'T' : kind === 'view' ? 'V' : kind === 'procedure' ? 'P' : kind === 'function' ? 'F' : kind === 'materialized-view' ? 'M' : 'O'
}
function objectKindLabel(kind: string): string {
  return kind === 'table' ? '表' : kind === 'view' ? '视图' : kind === 'materialized-view' ? '物化视图' : kind === 'procedure' ? '存储过程' : kind === 'function' ? '函数' : kind
}
function importEntryIssue(item: unknown): string | undefined {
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
  if (typeof entry.color !== 'string' || !['business', 'success', 'warn', 'error', 'neutral'].includes(entry.color)) return '环境颜色无效'
  if (entry.environment !== undefined && typeof entry.environment !== 'string') return '环境标签无效'
  return undefined
}

/** A short address summary built only from manifest options (host/port or file path, never a product branch). */
export function connectionSummary(connection: ConnectionView, drivers: ReturnType<typeof useWorkbench>['drivers']): string {
  const options = connection.options
  const host = optionText(options.host)
  const port = optionText(options.port)
  const database = optionText(options.database) || optionText(options.service) || optionText(options.path)
  if (host !== '') return `${host}${port === '' ? '' : `:${port}`}${database === '' ? '' : `/${database}`}`
  if (database !== '') return database
  const values = Object.values(options).filter((value): value is string | number | boolean => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean').map(String).filter((value) => value !== '')
  return values.length === 0 ? connection.productLabel ?? productLabelOf(drivers, connection.driverId, connection.productId) : values.slice(0, 3).join(' · ')
}

interface Draft {
  readonly id?: ConnectionId
  readonly name: string
  readonly driverId: string
  readonly productId: string
  readonly options: JsonObject
  readonly secrets: Record<string, string>
  readonly secretSource: Record<string, 'record' | 'env'>
  readonly envRefs: Record<string, string>
  readonly readOnly: boolean
  readonly environment: string
  readonly color: ConnectionColor
}

function firstProduct(drivers: ReturnType<typeof useWorkbench>['drivers']): { driverId: string; productId: string; manifest: ProductManifest } | undefined {
  for (const pack of drivers.packs) for (const product of pack.products) return { driverId: pack.id, productId: product.manifest.id, manifest: product.manifest }
  return undefined
}

function blankDraft(drivers: ReturnType<typeof useWorkbench>['drivers']): Draft {
  const first = firstProduct(drivers)
  return { name: '', driverId: first?.driverId ?? '', productId: first?.productId ?? '', options: defaultOptions(first?.manifest), secrets: {}, secretSource: {}, envRefs: {}, readOnly: false, environment: '', color: 'neutral' }
}

function draftOf(connection: ConnectionView): Draft {
  const secretSource: Record<string, 'record' | 'env'> = {}
  for (const status of connection.secretStatus) secretSource[status.slot] = status.source === 'env' ? 'env' : 'record'
  return {
    id: connection.id, name: connection.name, driverId: connection.driverId, productId: connection.productId, options: connection.options,
    secrets: {}, secretSource, envRefs: {}, readOnly: connection.readOnly, environment: connection.environment ?? '', color: connection.color,
  }
}

function ConnectionForm({ editing, drivers, onClose, onSaved }: {
  readonly editing?: ConnectionView
  readonly drivers: ReturnType<typeof useWorkbench>['drivers']
  readonly onClose: () => void
  readonly onSaved: (saved: ConnectionView) => Promise<void>
}): ReactNode {
  const { api, notify } = useWorkbench()
  const [draft, setDraft] = useState<Draft>(() => editing === undefined ? blankDraft(drivers) : draftOf(editing))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<UiError>()
  const [testResult, setTestResult] = useState<ConnectionTestResult>()
  const manifest = manifestFor(drivers, draft.driverId, draft.productId)
  const driverMissing = editing !== undefined && editing.driverInstalled === false
  const selectableFields = manifest?.fields.filter((field) => field.visibleWhen === undefined || JSON.stringify(draft.options[field.visibleWhen.field]) === JSON.stringify(field.visibleWhen.equals)) ?? []

  useEffect(() => {
    if (draft.driverId === '' && draft.productId === '') {
      const first = firstProduct(drivers)
      if (first !== undefined) setDraft({ ...draft, driverId: first.driverId, productId: first.productId, options: defaultOptions(first.manifest) })
    }
  }, [drivers, draft])

  const patch = (next: Partial<Draft>): void => { setError(undefined); setTestResult(undefined); setDraft({ ...draft, ...next }) }
  const selectProduct = (value: string): void => {
    const [driverId = '', productId = ''] = value.split('::')
    const next = manifestFor(drivers, driverId, productId)
    setError(undefined); setTestResult(undefined)
    setDraft({ ...draft, driverId, productId, options: defaultOptions(next), secrets: {}, secretSource: {}, envRefs: {} })
  }
  const setOption = (key: string, next: JsonValue | undefined): void => {
    const options = { ...draft.options }
    if (next === undefined) delete options[key]; else options[key] = next
    patch({ options })
  }

  const save = async (): Promise<void> => {
    setBusy(true); setError(undefined); setTestResult(undefined)
    try {
      const secrets: Record<string, string> = {}
      const secretBindings: Record<string, SecretBinding> = {}
      for (const slot of manifest?.secretSlots ?? []) {
        const source = draft.secretSource[slot.key] ?? 'record'
        if (source === 'env') {
          const ref = (draft.envRefs[slot.key] ?? '').trim()
          if (ref !== '') secretBindings[slot.key] = { kind: 'env', ref }
        } else {
          secretBindings[slot.key] = { kind: 'record' }
          const value = draft.secrets[slot.key] ?? ''
          if (value !== '') secrets[slot.key] = value
        }
      }
      const input: ConnectionSaveInput = {
        ...(draft.id === undefined ? {} : { id: draft.id }), name: draft.name.trim(), driverId: draft.driverId, productId: draft.productId,
        options: draft.options, readOnly: draft.readOnly, ...(draft.environment.trim() === '' ? {} : { environment: draft.environment.trim() }), color: draft.color,
        ...(Object.keys(secrets).length === 0 ? {} : { secrets }),
        ...(Object.keys(secretBindings).length === 0 ? {} : { secretBindings }),
      }
      const saved = await api.saveConnection(input)
      await onSaved(saved)
      notify(`已保存连接「${draft.name.trim()}」。凭据只保存在 Host 的凭据记录中。`)
      onClose()
    } catch (cause) { setError(toUiError(cause)) } finally { setBusy(false) }
  }

  const test = async (): Promise<void> => {
    setBusy(true); setError(undefined); setTestResult(undefined)
    try {
      const secrets: Record<string, string> = {}
      for (const slot of manifest?.secretSlots ?? []) if ((draft.secretSource[slot.key] ?? 'record') === 'record' && (draft.secrets[slot.key] ?? '') !== '') secrets[slot.key] = draft.secrets[slot.key]!
      const result = await api.testConnection({ ...(draft.id === undefined ? {} : { id: draft.id }), driverId: draft.driverId, productId: draft.productId, options: draft.options, secrets, readOnly: draft.readOnly })
      setTestResult(result)
      notify(`连接测试成功：${result.serverVersion}（${result.probeMs} ms）`)
    } catch (cause) { setError(toUiError(cause)) } finally { setBusy(false) }
  }

  const fieldRow = (label: string, control: ReactNode, required = false, hint?: string): ReactNode => (
    <div key={label}>
      <div style={{ ...ui.row, alignItems: 'flex-start' }}>
        <span className="dc-label" style={{ width: 108, paddingTop: 6 }}>{label}{required && <span style={ui.required}> *</span>}</span>
        <div style={{ flex: 1, minWidth: 0 }}>{control}</div>
      </div>
      {hint !== undefined && hint !== '' && <div className="dc-muted" style={{ paddingLeft: 116 }}>{hint}</div>}
    </div>
  )

  return (
    <Modal title={editing === undefined ? '新建连接' : '编辑连接'} onClose={() => { if (!busy) onClose() }} wide>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {fieldRow('名称', <input className="dc-input" data-dc-modal-autofocus="" aria-label="连接名称" value={draft.name} onChange={(event) => patch({ name: event.target.value })} />, true)}
        {fieldRow('产品', (
          <select className="dc-input" aria-label="数据库产品" value={`${draft.driverId}::${draft.productId}`} disabled={editing !== undefined || drivers.packs.length === 0} onChange={(event) => selectProduct(event.target.value)}>
            {drivers.packs.flatMap((pack) => pack.products.map((product) => (
              <option key={`${pack.id}::${product.manifest.id}`} value={`${pack.id}::${product.manifest.id}`}>{fieldText(product.manifest.label)} · {pack.id}/{pack.version}</option>
            )))}
          </select>
        ), true)}
        {driverMissing && <div className="dc-error">该连接引用的驱动未安装。可改名/删除/导出，但不能测试或打开；选项与凭据不能修改。</div>}
        {manifest === undefined && <div className="dc-muted">没有可用的产品 manifest。</div>}
        {manifest !== undefined && (
          <>
            {selectableFields.map((field) => {
              const value = draft.options[field.key]
              const disabled = driverMissing === true
              const common = { disabled, 'aria-label': fieldText(field.label) }
              if (field.kind === 'enum') return fieldRow(fieldText(field.label), (
                <select className="dc-input" {...common} value={typeof value === 'string' ? value : ''} onChange={(event) => setOption(field.key, event.target.value)}>
                  {field.options?.map((option) => <option key={option.value} value={option.value}>{fieldText(option.label)}</option>)}
                </select>
              ), field.required === true, fieldText(field.help))
              if (field.kind === 'boolean') return (
                <label key={field.key} style={{ ...ui.row, marginLeft: 116 }} className="dc-check">
                  <input type="checkbox" disabled={disabled} checked={value === true} onChange={(event) => setOption(field.key, event.target.checked)} />
                  <span>{fieldText(field.label)}</span>
                </label>
              )
              if (field.kind === 'integer') return fieldRow(fieldText(field.label), (
                <input className="dc-input" {...common} type="number" min={field.min} max={field.max} value={typeof value === 'number' ? value : ''} placeholder={field.placeholder} onChange={(event) => setOption(field.key, event.target.value === '' ? undefined : Number(event.target.value))} />
              ), field.required === true, fieldText(field.help))
              if (field.kind === 'keyValue') return fieldRow(fieldText(field.label), (
                <input className="dc-input dc-mono" {...common} defaultValue={value === undefined ? '' : JSON.stringify(value)} placeholder={field.placeholder} onChange={(event) => { try { setOption(field.key, JSON.parse(event.target.value) as JsonValue) } catch { /* keep typing */ } }} />
              ), field.required === true, fieldText(field.help))
              return fieldRow(fieldText(field.label), (
                <input className="dc-input" {...common} type={field.kind === 'url' ? 'url' : 'text'} value={typeof value === 'string' ? value : ''} placeholder={field.placeholder} onChange={(event) => setOption(field.key, event.target.value === '' ? undefined : event.target.value)} />
              ), field.required === true, fieldText(field.help))
            })}
            {manifest.secretSlots.map((slot: SecretSlotSpec) => {
              const source = draft.secretSource[slot.key] ?? 'record'
              const status = editing?.secretStatus.find((candidate) => candidate.slot === slot.key)
              return (
                <div key={`secret-${slot.key}`}>
                  <div style={{ ...ui.row, alignItems: 'flex-start' }}>
                    <span className="dc-label" style={{ width: 108, paddingTop: 6 }}>{fieldText(slot.label)}{slot.required && <span style={ui.required}> *</span>}</span>
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', gap: 6 }}>
                      <select className="dc-input" style={{ width: 98, flex: 'none' }} disabled={driverMissing} aria-label={`${fieldText(slot.label)}来源`} value={source} onChange={(event) => patch({ secretSource: { ...draft.secretSource, [slot.key]: event.target.value as 'record' | 'env' } })}>
                        <option value="record">凭据保存</option><option value="env">环境变量</option>
                      </select>
                      {source === 'record'
                        ? <input className="dc-input" style={{ flex: 1 }} disabled={driverMissing} type="password" autoComplete="new-password" aria-label={fieldText(slot.label)} placeholder={status?.configured === true && status.source === 'record' ? '留空保留现有值，输入则替换' : '输入凭据值'} value={draft.secrets[slot.key] ?? ''} onChange={(event) => patch({ secrets: { ...draft.secrets, [slot.key]: event.target.value } })} />
                        : <input className="dc-input" style={{ flex: 1 }} disabled={driverMissing} aria-label={`${fieldText(slot.label)}环境变量名`} placeholder={status?.source === 'env' ? '留空保留现有环境变量引用' : '环境变量名，如 DB_PASSWORD'} value={draft.envRefs[slot.key] ?? ''} onChange={(event) => patch({ envRefs: { ...draft.envRefs, [slot.key]: event.target.value } })} />}
                    </div>
                  </div>
                  <div className="dc-muted" style={{ paddingLeft: 116 }}>{status === undefined ? '尚未配置凭据' : status.configured ? `已配置（${status.source === 'env' ? '环境变量' : '凭据记录'}）` : '未配置'}</div>
                </div>
              )
            })}
          </>
        )}
        {fieldRow('环境', <input className="dc-input" value={draft.environment} placeholder="如 prod / uat / dev，可留空" maxLength={60} onChange={(event) => patch({ environment: event.target.value })} />, false, '显示在连接列表、工具栏与 AI 面板')}
        <div style={{ ...ui.row, alignItems: 'center' }}>
          <span className="dc-label" style={{ width: 108 }}>颜色</span>
          <div role="radiogroup" aria-label="环境颜色" style={{ display: 'flex', gap: 4 }} data-dc-color-picker="">
            {COLORS.map((color) => <button key={color.id} type="button" role="radio" className="dc-env-dot" data-dc-color={color.id} aria-checked={draft.color === color.id} title={color.title} aria-label={color.label} onClick={() => patch({ color: color.id })} />)}
          </div>
          {draft.environment.trim() === '' ? <span className="dc-muted">填了环境标签后显示</span> : <EnvTag environment={draft.environment.trim()} color={draft.color} />}
        </div>
        <label style={{ ...ui.row, paddingLeft: 108, gap: 6 }}><input type="checkbox" checked={draft.readOnly} onChange={(event) => patch({ readOnly: event.target.checked })} /><span className="dc-muted">只读连接（Host 与 SQL 门禁都会拒绝写）</span></label>
        {testResult !== undefined && <div className="dc-ok" role="status" data-dc-test="ok">连接正常 · 服务器 {testResult.serverVersion} · {testResult.probeMs} ms · 能力 {Object.values(testResult.effective.features).filter((feature) => feature.state === 'supported').length} 项</div>}
        {error !== undefined && <div className="dc-error" role="alert" data-dc-form-error="">{errorText(error)}</div>}
        <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
          <button type="button" className="dc-btn" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="dc-btn" onClick={() => void test()} disabled={busy || manifest === undefined || driverMissing}>测试</button>
          <button type="button" className="dc-btn dc-btn-primary" onClick={() => void save()} disabled={busy || draft.name.trim() === '' || manifest === undefined && editing === undefined}>{busy ? '处理中…' : editing === undefined ? '保存' : '保存修改'}</button>
        </div>
      </div>
    </Modal>
  )
}

export function ConnectionSidebar(): ReactNode {
  const workbench = useWorkbench()
  const { api, drivers, connections, connectionSessions, connectionConnecting, connectionErrors, selectedConnectionId, selectConnection, reloadConnections, notify, openDetail, openObjectDetail, layout, setLayoutValue, snapshots, snapshotErrors, contextMenu } = workbench
  const [query, setQuery] = useState('')
  const [cursorId, setCursorId] = useState('')
  const [editing, setEditing] = useState<ConnectionView | 'new' | undefined>(undefined)
  const [deleting, setDeleting] = useState<ConnectionView | undefined>(undefined)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<UiError>()
  const [panelError, setPanelError] = useState<UiError>()
  const [busy, setBusy] = useState(false)
  const [pendingImport, setPendingImport] = useState<ConnectionsExport>()
  const [objectHits, setObjectHits] = useState<readonly ObjectInfo[]>([])
  const [objectHitInfo, setObjectHitInfo] = useState<{ readonly loading: boolean; readonly maybeMore?: boolean; readonly error?: UiError; readonly text?: string }>({ loading: false })
  const importInput = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const dragStart = useRef(240)
  const collapsed = layout.connectionsCollapsed === '1'
  const width = widthOf(layout.connectionsWidth)

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return connections
    return connections.filter((item) => [item.name, item.environment ?? '', productLabelOf(drivers, item.driverId, item.productId), connectionSummary(item, drivers), item.id].some((text) => text.toLowerCase().includes(needle)))
  }, [connections, query, drivers])
  const selectedForSearch = connections.find((item) => item.id === selectedConnectionId)
  const searchTarget = selectedForSearch === undefined ? undefined : targetFromConnection(selectedForSearch, drivers)
  const searchTargetKey = searchTarget === undefined ? '' : targetKey(searchTarget)
  const searchSnapshot = searchTargetKey === '' ? undefined : snapshots[searchTargetKey]
  const objectQuery = query.trim()
  const canSearchObjects = objectQuery.length >= 2 && selectedForSearch !== undefined && connectionSessions[selectedForSearch.id] !== undefined && searchSnapshot !== undefined && isSupported(searchSnapshot.capabilities, 'catalog.search')
  useEffect(() => {
    setObjectHits([]); setObjectHitInfo({ loading: false })
    if (!canSearchObjects || searchTarget === undefined) return
    let cancelled = false
    setObjectHitInfo({ loading: true, text: objectQuery })
    const timer = setTimeout(() => {
      void api.searchObjects({ target: searchTarget, text: objectQuery, limit: 100 }).then((result) => {
        if (cancelled) return
        setObjectHits(result.items)
        setObjectHitInfo({ loading: false, maybeMore: result.maybeMore, text: objectQuery })
      }).catch((cause) => { if (!cancelled) setObjectHitInfo({ loading: false, error: toUiError(cause), text: objectQuery }) })
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [canSearchObjects, objectQuery, searchTargetKey])
  const rovingId = rows.some((row) => row.id === cursorId) ? cursorId
    : rows.some((row) => row.id === selectedConnectionId) ? selectedConnectionId : rows[0]?.id

  // Shared-menu edit/delete open the same modal state as the inline row buttons.
  useEffect(() => provideConnectionDialogHooks({
    edit: (connectionId) => {
      const item = connections.find((candidate) => candidate.id === connectionId)
      if (item !== undefined) { setPanelError(undefined); setEditing(item) }
    },
    delete: (connectionId) => {
      const item = connections.find((candidate) => candidate.id === connectionId)
      if (item !== undefined) { setDeleteError(undefined); setDeleting(item) }
    },
  }))

  const rowKeyDown = (event: React.KeyboardEvent<HTMLElement>, item: ConnectionView, index: number): void => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault(); setCursorId(item.id); selectConnection(item.id); return
    }
    const nextIndex = event.key === 'ArrowDown' ? (index + 1) % rows.length
      : event.key === 'ArrowUp' ? (index - 1 + rows.length) % rows.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : undefined
    if (nextIndex === undefined || rows.length === 0) return
    event.preventDefault()
    const next = rows[nextIndex]!
    setCursorId(next.id)
    listRef.current?.querySelectorAll<HTMLElement>('[role="option"]').item(nextIndex)?.focus()
  }

  const stateOf = (item: ConnectionView): 'connected' | 'connecting' | 'error' | 'disconnected' => {
    if (item.driverInstalled === false) return 'disconnected'
    if (connectionSessions[item.id] !== undefined) {
      const target = targetFromConnection(item, drivers)
      return snapshotErrors[targetKey(target)] !== undefined ? 'error' : 'connected'
    }
    if (connectionConnecting[item.id] === true) return 'connecting'
    if (connectionErrors[item.id] !== undefined) return 'error'
    return 'disconnected'
  }
  const stateWord = (state: string): string => state === 'connected' ? '已连接' : state === 'connecting' ? '连接中…' : state === 'error' ? '连接失败' : '未连接'

  const refresh = async (): Promise<void> => {
    setBusy(true); setPanelError(undefined)
    try { await reloadConnections() } catch (cause) { setPanelError(toUiError(cause)) } finally { setBusy(false) }
  }
  const exportAll = async (): Promise<void> => {
    try {
      const file = await api.exportConnections()
      const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = `dsh-data-center-connections-v2-${new Date().toISOString().slice(0, 10)}.json`; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
      notify(`已导出 ${connections.length} 个连接（v2，不含秘密）。`)
    } catch (cause) { setPanelError(toUiError(cause)) }
  }
  const importFile = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]; if (file === undefined) return
    setPanelError(undefined)
    try {
      const parsed = JSON.parse(await file.text()) as unknown
      if (typeof parsed !== 'object' || parsed === null || (parsed as Record<string, unknown>).format !== 'dsh-data-center/connections'
        || (parsed as Record<string, unknown>).version !== 2 || !Array.isArray((parsed as Record<string, unknown>).connections)
        || typeof (parsed as Record<string, unknown>).exportedAt !== 'number') {
        setPanelError({ code: 'client/import', message: '这不是 dsh-data-center 的 v2 连接导出文件（需要 format=dsh-data-center/connections、version=2 与 connections 数组）。' })
      } else setPendingImport(parsed as ConnectionsExport)
    } catch (cause) { setPanelError(toUiError(cause)) } finally { event.target.value = '' }
  }
  const confirmImport = async (): Promise<void> => {
    if (pendingImport === undefined) return
    setBusy(true); setPanelError(undefined)
    try {
      const imported = await api.importConnections(pendingImport)
      await reloadConnections()
      notify(`已导入 ${imported.length} 个连接（v2，不含秘密）。请为缺失的凭据配置值。`)
      setPendingImport(undefined)
    } catch (cause) {
      // Host saves entries sequentially: refresh rows already written, then show the failure.
      setPendingImport(undefined)
      setPanelError(toUiError(cause))
      try { await reloadConnections() } catch { /* keep the original import failure visible */ }
    } finally { setBusy(false) }
  }
  const confirmDelete = async (): Promise<void> => {
    if (deleting === undefined) return
    setDeleteBusy(true); setDeleteError(undefined)
    try { await api.deleteConnection(deleting.id); await reloadConnections(); notify(`已删除连接「${deleting.name}」。`); setDeleting(undefined) }
    catch (cause) { setDeleteError(toUiError(cause)) } finally { setDeleteBusy(false) }
  }
  const importEntries = pendingImport?.connections.map((item, index) => {
    const issue = importEntryIssue(item)
    const name = typeof (item as unknown as Record<string, unknown>).name === 'string' ? String((item as unknown as Record<string, unknown>).name) : '(未命名)'
    const duplicateExisting = connections.some((connection) => connection.name.toLowerCase() === name.toLowerCase())
    const duplicateEarlier = pendingImport.connections.slice(0, index).some((candidate) => typeof candidate.name === 'string' && candidate.name.toLowerCase() === name.toLowerCase())
    return { name, issue, duplicate: issue === undefined && (duplicateExisting || duplicateEarlier), index,
      driverId: typeof (item as unknown as Record<string, unknown>).driverId === 'string' ? String((item as unknown as Record<string, unknown>).driverId) : '',
      productId: typeof (item as unknown as Record<string, unknown>).productId === 'string' ? String((item as unknown as Record<string, unknown>).productId) : '' }
  }) ?? []
  const invalidImportCount = importEntries.filter((entry) => entry.issue !== undefined).length

  const expand = (): void => setLayoutValue('connectionsCollapsed', '0')
  const collapse = (): void => setLayoutValue('connectionsCollapsed', '1')
  const resize = (delta: number, start?: number): void => { setLayoutValue('connectionsWidth', String(Math.min(560, Math.max(160, Math.round((start ?? dragStart.current) + delta))))) }

  return (
    <div className="dc-panel" style={{ width: collapsed ? 36 : width, flex: 'none', position: 'relative' }} data-dc-connections="" data-dc-connections-collapsed={collapsed ? '' : undefined} data-dc-v2-restored="">
      {collapsed ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'space-between', padding: '8px 0 6px', minHeight: 0 }}>
          <button type="button" className="dc-btn dc-btn-ghost" style={{ writingMode: 'vertical-rl', padding: '8px 2px' }} onClick={expand} title="展开连接列表" aria-label="展开连接列表" data-dc-connections-expand="">连接</button>
          <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={expand} title="展开连接列表" aria-label="展开连接列表" data-dc-connections-toggle="">›</button>
        </div>
      ) : (
        <>
          <div className="dc-header" style={{ flexWrap: 'wrap' }}>
            <span style={{ flex: 1 }}>连接</span>
            <button type="button" className="dc-btn dc-btn-ghost" onClick={() => importInput.current?.click()} title="导入 v2 连接文件（不含秘密）" data-dc-import-open="">导入</button>
            <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void exportAll()} disabled={connections.length === 0} title="导出 v2 连接文件（不含秘密）" data-dc-export="">导出</button>
            <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void refresh()} disabled={busy} title="重新加载" aria-label="重新加载">⟳</button>
            <button type="button" className="dc-btn dc-btn-primary" onClick={() => { setPanelError(undefined); setEditing('new') }}>新建</button>
          </div>
          <input ref={importInput} type="file" accept="application/json,.json" style={{ display: 'none' }} onChange={(event) => void importFile(event)} aria-label="导入连接文件" />
          <div style={{ padding: '6px 10px 0' }}>
            <input className="dc-input" type="search" value={query} placeholder="搜索连接，或输入至少 2 个字符搜索当前连接的对象" aria-label="搜索连接与对象" onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') { event.preventDefault(); listRef.current?.querySelector<HTMLElement>('[role="option"][tabindex="0"]')?.focus() }
                else if (event.key === 'Escape') { if (query !== '') setQuery(''); else event.currentTarget.blur() }
              }} data-dc-connection-search="" style={{ width: '100%', boxSizing: 'border-box' }} />
          </div>
          <div style={ui.scroll}>
            {panelError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }} data-dc-connections-error="">{errorText(panelError)}</div>}
            {connections.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px' }}>还没有连接。点「新建」添加一个。</div>}
            {connections.length > 0 && rows.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px' }}>没有匹配的连接</div>}
            <div ref={listRef} role="listbox" aria-label="连接列表" data-dc-connection-list="">
              {rows.map((item, index) => {
                const status = stateOf(item); const selected = item.id === selectedConnectionId
                const missing = item.secretStatus.some((statusEntry) => !statusEntry.configured)
                const env = item.environment ?? ''
                const label = `${item.name} · ${connectionSummary(item, drivers)} · ${stateWord(status)}${env === '' ? '' : ` · ${env}`}`
                const trigger = contextMenu.getTriggerProps(connectionTarget(item.id, item.name), {
                  onContextMenu: () => { selectConnection(item.id); setCursorId(item.id) },
                  onKeyDown: (event) => rowKeyDown(event, item, index),
                })
                return (
                  <div key={item.id} role="option" aria-selected={selected} aria-label={label} tabIndex={item.id === rovingId ? 0 : -1}
                    data-dc-connection={item.id} data-dc-connection-state={status} data-dc-environment={env === '' ? undefined : env}
                    title={`${label} · 双击打开对象浏览`}
                    {...trigger}
                    onMouseDown={(event) => { if (event.button === 0 || event.button === 2) { selectConnection(item.id); setCursorId(item.id) } }} onDoubleClick={() => openDetail(item.id)}
                    onFocus={() => setCursorId(item.id)}
                    style={{ padding: '6px 10px', cursor: 'pointer', background: selected ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', display: 'flex', alignItems: 'stretch', gap: 6 }}>
                    {env !== '' && <EnvTag environment={env} color={item.color} variant="bar" />}
                    <span data-dc-connection-dot="" className="dc-dot" title={stateWord(status)} style={{ ...(status === 'connected' ? { background: 'var(--dsw-alias-state-success-primary)' } : status === 'connecting' ? { background: 'var(--dsw-alias-label-tertiary)' } : status === 'error' ? { background: 'var(--dsw-alias-state-error-primary)' } : { border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }), alignSelf: 'flex-start' }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: 4 }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</span>
                        <EnvTag environment={env} color={item.color} />
                        {missing && <span className="dc-error" title="凭据未配置：编辑该连接填写凭据，或显式改用环境变量"><span className="dc-vh">凭据未配置</span>●</span>}
                        {item.readOnly && <span className="dc-muted"> · 只读</span>}
                        {!item.driverInstalled && <span className="dc-error" title={`需安装驱动 ${item.driverId}`}> · 需安装驱动</span>}
                      </div>
                      <div className="dc-muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {connectionSummary(item, drivers)}
                      </div>
                    </div>
                    <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 1, flex: 'none' }}>
                      <button type="button" className="dc-btn dc-btn-ghost" style={{ height: 22, padding: '0 5px' }} title={`编辑连接「${item.name}」`} aria-label={`编辑连接 ${item.name}`}
                        onMouseDown={(event) => { event.stopPropagation() }} onClick={(event) => { event.stopPropagation(); setPanelError(undefined); setEditing(item) }} data-dc-connection-edit="">编辑</button>
                      <button type="button" className="dc-btn dc-btn-ghost" style={{ height: 22, padding: '0 5px', color: 'var(--dsw-alias-state-error-primary)' }} title={`删除连接「${item.name}」`} aria-label={`删除连接 ${item.name}`}
                        onMouseDown={(event) => { event.stopPropagation() }} onClick={(event) => { event.stopPropagation(); setDeleteError(undefined); setDeleting(item) }} data-dc-connection-delete="">删除</button>
                    </span>
                  </div>
                )
              })}
            </div>
            {objectQuery !== '' && (
              <div style={{ borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-object-search="" data-dc-object-search-connection={selectedConnectionId}>
                <div className="dc-header" style={{ padding: '6px 10px 2px' }} data-dc-object-search-title="">
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {objectQuery.length < 2 ? '对象搜索：再输入至少 2 个字符' : objectHitInfo.loading ? `正在搜索对象「${objectQuery}」…` : `对象搜索：${objectQuery}`}
                  </span>
                  {objectHitInfo.loading && <span className="dc-muted">正在读取…</span>}
                  {objectHitInfo.maybeMore === true && !objectHitInfo.loading && <span className="dc-muted" title="只返回前 100 个命中，请输入更精确的名称">结果已截断</span>}
                </div>
                {objectQuery.length >= 2 && !objectHitInfo.loading && !canSearchObjects && (
                  <div className="dc-muted" style={{ padding: '2px 10px 6px' }}>
                    {selectedForSearch === undefined ? '请先选择一个连接。' : searchSnapshot === undefined ? '等待当前连接的读取/能力探测完成后可搜索对象。' : '当前驱动未声明 catalog.search，无法搜索对象。'}
                  </div>
                )}
                {objectHitInfo.error !== undefined && <div className="dc-error" role="alert" style={{ padding: '2px 10px' }} data-dc-object-search-error="">{errorText(objectHitInfo.error)}</div>}
                {canSearchObjects && !objectHitInfo.loading && objectHitInfo.error === undefined && objectHitInfo.text === objectQuery && objectHits.length === 0 && <div className="dc-muted" style={{ padding: '2px 10px 6px' }} data-dc-object-search-empty="">没有匹配的对象。</div>}
                {objectHits.length > 0 && (
                  <div role="listbox" aria-label={`对象搜索结果：${objectQuery}`} data-dc-object-search-results="">
                    {objectHits.map((hit) => {
                      const hitLabel = hit.schema === undefined || hit.schema === '' ? hit.name : `${hit.schema}.${hit.name}`
                      return (
                        <div key={`${hit.schema ?? ''}.${hit.kind}.${hit.name}`} role="option" aria-selected={false} tabIndex={0}
                          data-dc-hit={`${hit.schema ?? ''}.${hit.kind}.${hit.name}`} data-dc-object-kind={hit.kind} data-dc-object-name={hit.name}
                          title={`${hitLabel} · ${objectKindLabel(hit.kind)} · 点击查看结构，Alt / ⌘+点击查看数据`}
                          onClick={(event) => openObjectDetail(selectedConnectionId, hit, event.altKey || event.metaKey ? 'data' : 'columns', hit.schema === undefined || hit.schema === '' ? undefined : hit.schema)}
                          onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openObjectDetail(selectedConnectionId, hit, event.altKey || event.metaKey ? 'data' : 'columns', hit.schema === undefined || hit.schema === '' ? undefined : hit.schema) } }}
                          style={{ padding: '2px 10px 2px 18px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span className="dc-muted dc-mono" style={{ width: 10 }} aria-hidden="true">{objectKindGlyph(hit.kind)}</span>
                          <span className="dc-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hitLabel}</span>
                          <span className="dc-muted" style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>{objectKindLabel(hit.kind)}</span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
          <div style={{ flex: 'none', display: 'flex', justifyContent: 'flex-end', padding: '2px 6px', borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-connections-footer="">
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={collapse} title="收起连接列表" aria-label="收起连接列表" data-dc-connections-toggle="">‹</button>
          </div>
          <Splitter orientation="vertical" label="拖动调整连接列表宽度" testId="data-dc-connections-splitter"
            style={{ position: 'absolute', top: 0, bottom: 0, right: 0, width: 6, zIndex: 2 }}
            onDragStart={() => { dragStart.current = width }} onDrag={(dx) => resize(dx)} onStep={(direction) => resize(direction * SPLITTER_STEP, width)} />
        </>
      )}
      {editing !== undefined && (
        <ConnectionForm
          editing={editing === 'new' ? undefined : editing} drivers={drivers}
          onClose={() => setEditing(undefined)}
          onSaved={async (saved) => { await reloadConnections(); selectConnection(saved.id) }}
        />
      )}
      {deleting !== undefined && (
        <ConfirmDialog title="删除连接" confirmLabel="删除" cancelLabel="取消" danger busy={deleteBusy}
          onConfirm={() => void confirmDelete()} onCancel={() => { setDeleting(undefined); setDeleteError(undefined) }}>
          <div>删除连接「{deleting.name}」（{connectionSummary(deleting, drivers)}）？此操作不可撤销。</div>
          <div className="dc-muted">该连接保存在 Host 凭据记录中的专用凭据也会被清理；原凭据记录不用于其它连接时不会被其它地方复用。</div>
          {deleteError !== undefined && <div className="dc-error" role="alert">{errorText(deleteError)}</div>}
        </ConfirmDialog>
      )}
      {pendingImport !== undefined && (
        <Modal title="导入连接（v2）" onClose={() => { if (!busy) setPendingImport(undefined) }} wide>
          <div style={{ lineHeight: 1.6 }}>将导入 {pendingImport.connections.length} 个连接定义；文件不含密码，凭据记录型槽位需要导入后重新填写，环境变量引用会保留。</div>
          <div className="dc-muted" style={{ marginBottom: 4 }}>同名连接不会被覆盖：Host 会为导入项自动重命名（例如「名称 (2)」）。确认后才会写入。</div>
          <div style={{ maxHeight: '42vh', overflow: 'auto', borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-import-preview="">
            {importEntries.map((entry) => (
              <div key={entry.index} style={{ ...ui.row, alignItems: 'baseline', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)' }} data-dc-import-entry={entry.index} data-dc-import-status={entry.issue !== undefined ? 'invalid' : entry.duplicate ? 'rename' : 'new'}>
                <span className="dc-muted" style={{ width: 20 }}>{entry.index + 1}.</span>
                <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.name}</strong>
                <span className="dc-muted dc-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.driverId}/{entry.productId}</span>
                <span style={{ marginLeft: 'auto', flex: 'none' }} className={entry.issue === undefined ? 'dc-muted' : 'dc-error'}>{entry.issue ?? (entry.duplicate ? '同名 → 自动重命名' : '新增')}</span>
              </div>
            ))}
          </div>
          {invalidImportCount > 0 && <div className="dc-error" role="alert" style={{ marginTop: 4 }}>有 {invalidImportCount} 条无效条目；请修正文件后再导入，未写入任何连接。</div>}
          {panelError !== undefined && <div className="dc-error" role="alert" style={{ marginTop: 4 }}>{errorText(panelError)}</div>}
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
            <button type="button" className="dc-btn" disabled={busy} onClick={() => setPendingImport(undefined)}>取消</button>
            <button type="button" className="dc-btn dc-btn-primary" disabled={busy || invalidImportCount > 0} onClick={() => void confirmImport()} data-dc-import-confirm="">{busy ? '导入中…' : '确认导入'}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}
