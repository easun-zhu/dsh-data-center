/** Connection contents tab: namespace → objects → columns/indexes/keys/DDL/data, using v2 catalog RPCs. */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { CellValue, ObjectDescription, ObjectInfo, RoutineInfo, RoutineSource, ServerSession } from '@dsh-data-center/driver-sdk/wire'
import { parseEditText } from '@dsh-data-center/driver-sdk/cells'
import type { EditOperation, TableEditPreview, TargetRequest, TargetSnapshot } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { useWorkbench, type DetailTab } from './bridge.ts'
import { featureReason, formatBytes, isSupported, manifestFor, targetFromConnection, targetKey } from './helpers.ts'
import { ConfirmDialog, copyText, cx, errorText, panelProps, TabList, ui } from './ui.tsx'
import { previewSelect } from './sql.ts'
import { connectionSummary } from './ConnectionSidebar.tsx'
import { TableDataEditor } from './TableDataEditor.tsx'

type ObjectSection = 'columns' | 'indexes' | 'foreignKeys' | 'ddl' | 'data'

function ObjectDataEditor({ target, snapshot, description }: { readonly target: TargetRequest; readonly snapshot: TargetSnapshot; readonly description: ObjectDescription }): ReactNode {
  const { api } = useWorkbench()
  const editableColumns = description.columns.filter((column) => column.editable && !description.rowIdentity.columns.includes(column.name))
  const defaultColumn = editableColumns[0]?.name ?? ''
  const [mode, setMode] = useState<'update' | 'delete'>('update')
  const [valueColumn, setValueColumn] = useState(defaultColumn)
  const [valueInput, setValueInput] = useState('')
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({})
  const [preview, setPreview] = useState<TableEditPreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<UiError>()
  const [notice, setNotice] = useState('')
  const supported = isSupported(snapshot.capabilities, 'data.edit')

  if (!supported) return <div className="dc-muted" style={{ padding: 10 }}>数据编辑不可用：{featureReason(snapshot.capabilities.features['data.edit']) ?? '驱动未声明 data.edit'}</div>
  if (description.rowIdentity.columns.length === 0) return <div className="dc-muted" style={{ padding: 10 }}>该对象没有稳定行身份，Host 已将其视为只读。</div>

  const buildOperation = (): EditOperation | undefined => {
    const key: Record<string, CellValue> = {}
    for (const name of description.rowIdentity.columns) {
      const column = description.columns.find((candidate) => candidate.name === name)!
      const cell = parseEditText(keyInputs[name] ?? '', column)
      if (cell === undefined) { setError({ code: 'client/validation', message: `行标识列 ${name} 的输入无法解析为 ${column.logicalType}` }); return undefined }
      key[name] = cell
    }
    if (mode === 'delete') return { kind: 'delete', key }
    const column = description.columns.find((candidate) => candidate.name === valueColumn)
    if (column === undefined) { setError({ code: 'client/validation', message: '请选择要更新的可编辑列。' }); return undefined }
    const cell = parseEditText(valueInput, column)
    if (cell === undefined) { setError({ code: 'client/validation', message: `新值无法解析为 ${column.logicalType}` }); return undefined }
    return { kind: 'update', key, values: { [column.name]: cell } }
  }
  const previewEdit = async (): Promise<void> => {
    const operation = buildOperation(); if (operation === undefined) return
    setError(undefined); setNotice(''); setPreview(undefined); setBusy(true)
    try { setPreview(await api.previewEdit({ target, object: description.ref, operation })) }
    catch (cause) { setError(toUiError(cause)) } finally { setBusy(false) }
  }
  const applyEdit = async (): Promise<void> => {
    if (preview === undefined) return
    if (!window.confirm('这会实际修改数据库。应用仅在预览摘要匹配且同一 generation 时执行一次，是否继续？')) return
    setBusy(true); setError(undefined)
    try {
      const result = await api.applyEdit({ previewId: preview.previewId, digest: preview.digest })
      setNotice(`已应用，影响 ${result.affectedRows} 行（replayed=${String(result.replayed)}）。`); setPreview(undefined)
    } catch (cause) {
      const uiError = toUiError(cause); setError(uiError)
      if (uiError.code.endsWith('approval-stale') || uiError.code.endsWith('approval-required')) setPreview(undefined)
    } finally { setBusy(false) }
  }

  return (
    <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }} data-dc-object-edit="">
      <div className="dc-muted">v2 的编辑入口使用 Host 的行身份、参数绑定与预览摘要；下表是受控更新 / 删除单行的表单。</div>
      <div style={ui.row}>
        <span className="dc-label">操作</span>
        <select className="dc-input" style={{ width: 'auto' }} value={mode} onChange={(event) => { setMode(event.target.value as 'update' | 'delete'); setPreview(undefined); setError(undefined) }}><option value="update">更新一行</option><option value="delete">删除一行</option></select>
        {mode === 'update' && <select className="dc-input" style={{ width: 'auto' }} value={valueColumn} onChange={(event) => { setValueColumn(event.target.value); setPreview(undefined) }}>{editableColumns.map((column) => <option key={column.name} value={column.name}>{column.name} ({column.logicalType})</option>)}</select>}
      </div>
      {description.rowIdentity.columns.map((name) => {
        const column = description.columns.find((candidate) => candidate.name === name)
        return <label key={name} style={ui.row}><span className="dc-label">行标识 {name}</span><input className="dc-input" style={{ flex: 1 }} placeholder={column?.logicalType ?? '值'} value={keyInputs[name] ?? ''} onChange={(event) => { setKeyInputs({ ...keyInputs, [name]: event.target.value }); setPreview(undefined) }} /></label>
      })}
      {mode === 'update' && <label style={ui.row}><span className="dc-label">新值</span><input className="dc-input" style={{ flex: 1 }} placeholder={description.columns.find((column) => column.name === valueColumn)?.logicalType ?? ''} value={valueInput} onChange={(event) => { setValueInput(event.target.value); setPreview(undefined) }} /></label>}
      <div><button type="button" className="dc-btn" disabled={busy} onClick={() => void previewEdit()} data-dc-edit-preview="">生成预览（不执行）</button></div>
      {preview !== undefined && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="dc-muted">摘要 {preview.digest.slice(0, 16)}… · 过期 {new Date(preview.expiresAt).toLocaleTimeString()}</div>
          {preview.statements.map((statement, index) => <div key={index} style={{ borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', paddingTop: 4 }}><strong>{statement.summary}</strong><pre className="dc-ddl">{statement.preview}</pre></div>)}
          <div><button type="button" className="dc-btn dc-btn-primary" disabled={busy} onClick={() => void applyEdit()} data-dc-edit-apply="">确认应用（一次消费）</button></div>
        </div>
      )}
      {notice !== '' && <div className="dc-ok" role="status">{notice}</div>}
      {error !== undefined && <div className="dc-error" role="alert">{errorText(error)}</div>}
    </div>
  )
}

function ObjectDetailView({ tab, target, snapshot, namespace, object, initialSection = 'columns', onBack }: {
  readonly tab: DetailTab
  readonly target: TargetRequest
  readonly snapshot: TargetSnapshot
  readonly namespace: string
  readonly object: ObjectInfo
  readonly initialSection?: ObjectSection
  readonly onBack: () => void
}): ReactNode {
  const { api, connections, drivers, openSqlInTab, selectConnection } = useWorkbench()
  const [description, setDescription] = useState<ObjectDescription>()
  const [ddl, setDdl] = useState<string>()
  const [section, setSection] = useState<ObjectSection>(initialSection)
  const [error, setError] = useState<UiError>()
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  const [reload, setReload] = useState(0)
  const ref = useMemo(() => ({ namespace: object.schema === undefined || object.schema === '' ? (namespace === '' ? [] : [namespace]) : [object.schema], name: object.name, kind: object.kind }), [namespace, object.schema, object.name, object.kind])
  const objectKey = JSON.stringify(ref)

  useEffect(() => {
    let cancelled = false
    setLoading(true); setError(undefined); setDescription(undefined); setDdl(undefined); setSection(initialSection)
    void api.describeObject({ target, object: ref }).then((result) => {
      if (cancelled) return
      setDescription(result.object)
      if (result.ddlAvailable) void api.getDdl({ target, object: ref }).then((ddlResult) => { if (!cancelled) setDdl(ddlResult.ddl) }).catch((cause) => { if (!cancelled) setError(toUiError(cause)) })
    }).catch((cause) => { if (!cancelled) setError(toUiError(cause)) }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [objectKey, targetKey(target), reload])

  const connection = connections.find((candidate) => candidate.id === tab.connectionId)
  const manifest = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)
  const viewData = (): void => {
    if (manifest === undefined) return
    selectConnection(tab.connectionId)
    openSqlInTab(previewSelect(manifest.authoring, ref.namespace, ref.name), `数据 · ${object.name}`)
  }
  const indexKind = (kind: string): string => kind === 'primary' ? '主键' : kind === 'unique' ? '唯一' : kind === 'nonUnique' ? '普通' : kind === 'fulltext' ? '全文' : kind === 'spatial' ? '空间' : kind
  const sections: readonly { readonly id: ObjectSection; readonly label: string; readonly enabled: boolean }[] = [
    { id: 'columns', label: '列', enabled: true }, { id: 'indexes', label: '索引', enabled: description !== undefined },
    { id: 'foreignKeys', label: '外键', enabled: description !== undefined }, { id: 'ddl', label: 'DDL', enabled: description !== undefined }, { id: 'data', label: '数据', enabled: description !== undefined },
  ]

  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-object-detail={object.name}>
      <div className="dc-header" style={{ flex: 'none' }}>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={onBack} title="返回对象列表" data-dc-object-back="">← {namespace === '' ? '对象' : namespace}</button>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${ref.namespace.join('.')}.${object.name}`}>{object.name}</span>
        <span className="dc-pill">{object.kind === 'table' ? '表' : object.kind === 'view' ? '视图' : object.kind}</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="dc-btn" onClick={viewData} disabled={description === undefined} title="在新 SQL 标签中打开 SELECT *，由你确认后执行" data-dc-view-data="">查看数据</button>
        <button type="button" className="dc-btn" onClick={() => setReload((value) => value + 1)} disabled={loading} title="刷新对象描述">⟳</button>
      </div>
      {loading && description === undefined && <div className="dc-muted" style={{ padding: 10 }}>正在读取对象结构…</div>}
      {error !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }}>{errorText(error)}</div>}
      {description !== undefined && (
        <>
          <TabList label={`${object.name} 的详情分区`} activeId={section} onSelect={(id) => setSection(id as ObjectSection)} style={{ display: 'flex', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}
            tabs={sections.filter((item) => item.enabled).map((item) => ({ id: item.id, label: item.label, extra: { 'data-dc-object-section': item.id } }))} />
          <div {...panelProps(tab.id)} style={ui.scroll} data-dc-object-section-panel={section}>
            {section === 'columns' && (
              <table className="dc-table"><thead><tr><th className="dc-th">名称</th><th className="dc-th">类型</th><th className="dc-th">可空</th><th className="dc-th">键</th><th className="dc-th">标记</th><th className="dc-th">可编辑</th></tr></thead>
                <tbody>{description.columns.map((column) => (
                  <tr key={column.name}><td className="dc-td dc-mono">{column.name}</td><td className="dc-td">{column.logicalType} <span className="dc-muted">{column.nativeType}</span></td><td className="dc-td">{column.nullable ? '是' : '否'}</td><td className="dc-td">{description.rowIdentity.columns.includes(column.name) ? description.rowIdentity.kind : ''}</td><td className="dc-td dc-muted">{[column.generated ? '生成列' : '', column.identity ? '标识列' : ''].filter(Boolean).join(' · ') || '—'}</td><td className="dc-td">{column.editable ? '是' : '否'}</td></tr>
                ))}</tbody></table>
            )}
            {section === 'indexes' && (description.indexes.length === 0 ? <div className="dc-muted" style={{ padding: 10 }}>该表没有索引。</div> : (
              <table className="dc-table"><thead><tr><th className="dc-th">名称</th><th className="dc-th">类型</th><th className="dc-th">列</th><th className="dc-th">方法</th></tr></thead><tbody>{description.indexes.map((index) => <tr key={index.name}><td className="dc-td dc-mono">{index.name}</td><td className="dc-td">{indexKind(index.kind)}{index.partial === true ? ' · 部分索引' : ''}</td><td className="dc-td dc-mono">{index.columns.join(', ')}</td><td className="dc-td dc-muted">{index.method ?? '—'}</td></tr>)}</tbody></table>
            ))}
            {section === 'foreignKeys' && (description.foreignKeys.length === 0 ? <div className="dc-muted" style={{ padding: 10 }}>该表没有外键。</div> : (
              <table className="dc-table"><thead><tr><th className="dc-th">名称</th><th className="dc-th">列</th><th className="dc-th">引用</th></tr></thead><tbody>{description.foreignKeys.map((foreign) => <tr key={foreign.name}><td className="dc-td dc-mono">{foreign.name}</td><td className="dc-td dc-mono">{foreign.columns.join(', ')}</td><td className="dc-td dc-mono">{[...foreign.references.namespace, foreign.references.table].join('.')} ({foreign.references.columns.join(', ')})</td></tr>)}</tbody></table>
            ))}
            {section === 'ddl' && (ddl === undefined ? <div className="dc-muted" style={{ padding: 10 }}>{description.columns.length === 0 ? '没有 DDL。' : '正在读取 DDL…'}</div> : <div style={{ padding: 10 }}><div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 4 }}><button type="button" className="dc-btn dc-btn-ghost" onClick={() => { void copyText(ddl).then((ok) => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1500) } }) }}>{copied ? '已复制' : '复制'}</button></div><pre className="dc-ddl">{ddl}</pre></div>)}
            {section === 'data' && <TableDataEditor key={description.ref.namespace.join('.') + description.ref.name} target={target} snapshot={snapshot} description={description} authoring={manifest?.authoring} />}
          </div>
        </>
      )}
    </div>
  )
}

function RoutinesView({ target, namespace, snapshot }: { readonly target: TargetRequest; readonly namespace: string; readonly snapshot: TargetSnapshot }): ReactNode {
  const { api } = useWorkbench()
  const [routines, setRoutines] = useState<readonly RoutineInfo[]>()
  const [error, setError] = useState<UiError>()
  const [source, setSource] = useState<RoutineSource>()
  const [sourceError, setSourceError] = useState<UiError>()
  const supported = isSupported(snapshot.capabilities, 'catalog.routines')
  useEffect(() => {
    if (!supported) return
    let cancelled = false
    setRoutines(undefined); setError(undefined); setSource(undefined); setSourceError(undefined)
    void api.listRoutines({ target: { ...target, namespace: namespace === '' ? [] : [namespace] } }).then((result) => { if (!cancelled) setRoutines(result.items) }).catch((cause) => { if (!cancelled) setError(toUiError(cause)) })
    return () => { cancelled = true }
  }, [namespace, targetKey(target), supported])
  const open = (routine: RoutineInfo): void => {
    setSourceError(undefined)
    void api.getRoutineSource({ target: { ...target, namespace: namespace === '' ? [] : [namespace] }, object: { namespace: routine.namespace.length === 0 ? (namespace === '' ? [] : [namespace]) : routine.namespace, name: routine.name, kind: routine.kind } })
      .then(setSource).catch((cause) => setSourceError(toUiError(cause)))
  }
  if (!supported) return <div className="dc-muted" style={{ padding: 10 }}>当前驱动未提供过程 / 函数目录：{featureReason(snapshot.capabilities.features['catalog.routines']) ?? '未声明 catalog.routines'}</div>
  if (source !== undefined) return <div style={{ padding: 10 }}><button type="button" className="dc-btn" onClick={() => setSource(undefined)}>← 返回过程列表</button><pre className="dc-ddl" style={{ marginTop: 8 }}>{source.source}</pre></div>
  return (
    <div>
      {error !== undefined && <div className="dc-error" style={{ padding: 8 }}>{errorText(error)}</div>}
      {sourceError !== undefined && <div className="dc-error" style={{ padding: 8 }}>{errorText(sourceError)}</div>}
      {routines === undefined && error === undefined ? <div className="dc-muted" style={{ padding: 10 }}>正在读取…</div> : routines !== undefined && routines.length === 0 ? <div className="dc-muted" style={{ padding: 10 }}>该命名空间没有存储过程或函数。</div> : (
        <table className="dc-table"><thead><tr><th className="dc-th">名称</th><th className="dc-th">类型</th><th className="dc-th">签名</th></tr></thead><tbody>{routines?.map((routine) => <tr key={`${routine.kind}.${routine.namespace.join('.')}.${routine.name}.${routine.signature ?? ''}`} style={{ cursor: 'pointer' }} onClick={() => open(routine)}><td className="dc-td dc-mono">{routine.name}</td><td className="dc-td">{routine.kind === 'procedure' ? '存储过程' : '函数'}</td><td className="dc-td dc-muted dc-mono">{routine.signature ?? ''}</td></tr>)}</tbody></table>
      )}
    </div>
  )
}

export function ConnectionDetail({ tab }: { readonly tab: DetailTab }): ReactNode {
  const workbench = useWorkbench()
  const { api, connections, drivers, connectionSessions, connectionConnecting, connectionErrors, connectConnection, disconnectConnection, snapshots, snapshotErrors, snapshotLoading, openSqlInTab, selectConnection, refreshSnapshot, detailFocus, notify } = workbench
  const connection = connections.find((candidate) => candidate.id === tab.connectionId)
  const target = connection === undefined ? undefined : targetFromConnection(connection, drivers)
  const key = target === undefined ? '' : targetKey(target)
  const snapshot = key === '' ? undefined : snapshots[key]
  const snapshotError = key === '' ? undefined : snapshotErrors[key]
  const loadingSnapshot = key !== '' && snapshotLoading[key] === true
  const session = connection === undefined ? undefined : connectionSessions[connection.id]
  const connecting = connection !== undefined && session === undefined && connectionConnecting[connection.id] === true
  const sessionError = connection === undefined ? undefined : connectionErrors[connection.id]
  const shownError = sessionError ?? snapshotError
  const manifest = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)
  const [namespaces, setNamespaces] = useState<readonly string[]>([])
  const [pickedNamespace, setPickedNamespace] = useState<string | null>(null)
  const [objects, setObjects] = useState<readonly ObjectInfo[]>()
  const [objectsTruncated, setObjectsTruncated] = useState(false)
  const [objectsError, setObjectsError] = useState<UiError>()
  const [objectsLoading, setObjectsLoading] = useState(false)
  const [objectFilter, setObjectFilter] = useState('')
  const [section, setSection] = useState<'tables' | 'routines' | 'sessions'>('tables')
  const [selectedObject, setSelectedObject] = useState<ObjectInfo>()
  const [objectInitialSection, setObjectInitialSection] = useState<ObjectSection>('columns')
  const [objectFocusNonce, setObjectFocusNonce] = useState(0)
  const [sessions, setSessions] = useState<readonly ServerSession[]>()
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState<UiError>()
  const [killing, setKilling] = useState<ServerSession>()
  const [killBusy, setKillBusy] = useState(false)
  const [killError, setKillError] = useState<UiError>()
  const [reload, setReload] = useState(0)
  const targetKeyValue = key
  const defaultNamespace = target?.namespace?.[0] ?? ''
  const namespace = pickedNamespace ?? (defaultNamespace !== '' ? defaultNamespace : namespaces[0] ?? '')

  useEffect(() => { setPickedNamespace(null); setSelectedObject(undefined); setSection('tables'); setObjectFilter('') }, [tab.connectionId, connection?.revision])
  useEffect(() => {
    if (detailFocus === undefined || detailFocus.connectionId !== tab.connectionId) return
    setPickedNamespace(detailFocus.namespace)
    setSelectedObject(detailFocus.object)
    setObjectInitialSection(detailFocus.section)
    setObjectFocusNonce(detailFocus.nonce)
    setSection('tables'); setObjectFilter('')
  }, [detailFocus?.nonce, tab.connectionId])
  useEffect(() => {
    let cancelled = false
    setNamespaces([])
    if (target === undefined || snapshot === undefined || !isSupported(snapshot.capabilities, 'catalog.browse')) return
    void api.listNamespaces({ target }).then((result) => { if (!cancelled) setNamespaces(result.items) }).catch((cause) => { if (!cancelled) setObjectsError(toUiError(cause)) })
    return () => { cancelled = true }
  }, [targetKeyValue, snapshot === undefined, reload])
  useEffect(() => {
    let cancelled = false
    setObjects(undefined); setObjectsError(undefined); setObjectsTruncated(false)
    if (target === undefined || snapshot === undefined || !isSupported(snapshot.capabilities, 'catalog.browse') || namespace === '') return
    setObjectsLoading(true)
    void api.listObjects({ target, namespace: namespace === '' ? [] : [namespace], limit: 5000 }).then((result) => {
      if (cancelled) return
      setObjects(result.items); setObjectsTruncated(result.truncated === true)
    }).catch((cause) => { if (!cancelled) setObjectsError(toUiError(cause)) }).finally(() => { if (!cancelled) setObjectsLoading(false) })
    return () => { cancelled = true }
  }, [targetKeyValue, snapshot === undefined, namespace, reload])
  const sessionsSupported = snapshot !== undefined && isSupported(snapshot.capabilities, 'session.list')
  useEffect(() => {
    if (section !== 'sessions' || !sessionsSupported || target === undefined) return
    let cancelled = false
    setSessionsLoading(true); setSessionsError(undefined)
    void api.listServerSessions({ target }).then((result) => { if (!cancelled) setSessions(result.items) })
      .catch((cause) => { if (!cancelled) setSessionsError(toUiError(cause)) })
      .finally(() => { if (!cancelled) setSessionsLoading(false) })
    return () => { cancelled = true }
  }, [section, targetKeyValue, sessionsSupported, reload])
  const confirmKill = async (): Promise<void> => {
    if (killing === undefined || target === undefined) return
    setKillBusy(true); setKillError(undefined)
    try {
      await api.killServerSession({ target, sessionId: killing.id })
      notify(`已结束服务器会话 ${killing.id}。`)
      setKilling(undefined); setReload((value) => value + 1)
    } catch (cause) { setKillError(toUiError(cause)) } finally { setKillBusy(false) }
  }

  if (connection === undefined) return <div className="dc-panel" style={{ padding: 16 }}><div className="dc-error">该连接已被删除，无法浏览对象。</div></div>
  const supported = snapshot !== undefined && isSupported(snapshot.capabilities, 'catalog.browse')
  const displayedObjects = (objects ?? []).filter((object) => objectFilter.trim() === '' || object.name.toLowerCase().includes(objectFilter.trim().toLowerCase()))
  const sectionTabs: readonly { readonly id: 'tables' | 'routines' | 'sessions'; readonly label: string }[] = [
    { id: 'tables', label: `表${namespace === '' ? '' : ` · ${namespace}`}` },
    ...(snapshot !== undefined && isSupported(snapshot.capabilities, 'catalog.routines') ? [{ id: 'routines' as const, label: '过程' }] : []),
    ...(sessionsSupported && snapshot !== undefined && isSupported(snapshot.capabilities, 'session.kill') ? [{ id: 'sessions' as const, label: '会话' }] : []),
  ]

  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-connection-detail={connection.id} data-dc-connection-state={connecting ? 'connecting' : session !== undefined ? 'connected' : shownError !== undefined ? 'error' : 'disconnected'}>
      <div className="dc-header" style={{ flex: 'none' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${connection.name} · ${connectionSummary(connection, drivers)}`}>{connection.name} · {connectionSummary(connection, drivers)}</span>
        {snapshot !== undefined && <span className="dc-muted">{snapshot.capabilities.serverVersion}</span>}
        <span style={{ flex: 1 }} />
        <span className={shownError !== undefined ? 'dc-error' : 'dc-muted'} data-dc-connection-state-label="">{shownError !== undefined ? '连接失败' : connecting ? '连接中…' : session !== undefined ? '已连接' : '未连接'}</span>
        {session !== undefined
          ? <button type="button" className="dc-btn" onClick={() => void disconnectConnection(connection.id)} data-dc-connection-disconnect="">断开</button>
          : <button type="button" className="dc-btn" onClick={() => void connectConnection(connection.id)} disabled={connecting} data-dc-connection-connect="">{connecting ? '连接中…' : '连接'}</button>}
        <button type="button" className="dc-btn" onClick={() => { setReload((value) => value + 1); void refreshSnapshot(connection.id) }} disabled={loadingSnapshot || connecting} title="刷新连接状态与对象目录" aria-label="刷新对象目录">⟳</button>
      </div>
      {shownError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }} data-dc-connection-error="">{errorText(shownError)}</div>}
      {session === undefined && !connecting && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }} data-dc-connection-disconnected="">当前未连接。空闲保留的浏览会话会自动释放；点「连接」或运行 SQL 时再按需建立新连接。</div>}
      {loadingSnapshot && snapshot === undefined && <div style={{ ...ui.scroll, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-label-tertiary)' }}>正在读取连接能力…</div>}
      {snapshot !== undefined && !supported && <div className="dc-muted" style={{ padding: 12 }}>当前驱动不提供对象目录：{featureReason(snapshot.capabilities.features['catalog.browse']) ?? '未声明 catalog.browse'}</div>}
      {snapshot !== undefined && supported && (
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <section style={{ width: 200, flex: 'none', borderRight: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', display: 'flex', flexDirection: 'column', minHeight: 0 }} data-dc-databases="">
            <div className="dc-header" style={{ paddingBottom: 4, paddingTop: 6 }}>{manifest?.namespaces[0]?.label !== undefined ? (typeof manifest.namespaces[0].label === 'string' ? manifest.namespaces[0].label : manifest.namespaces[0].label.zh ?? manifest.namespaces[0].label.en ?? '库') : '库'}{namespaces.length === 0 ? '' : ` (${namespaces.length})`}</div>
            <div style={ui.scroll}>
              {namespaces.length === 0 && objectsLoading && <div className="dc-muted" style={{ padding: '4px 10px' }}>正在读取…</div>}
              <ul role="listbox" aria-label="命名空间列表" style={{ listStyle: 'none', margin: 0, padding: 0 }} data-dc-database-list="">
                {namespaces.map((name) => { const selected = name === namespace; return <li key={name} role="option" aria-selected={selected} tabIndex={selected ? 0 : -1} data-dc-database={name} onMouseDown={() => { setPickedNamespace(name); setSelectedObject(undefined); setObjectFilter(''); setSection('tables') }} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setPickedNamespace(name); setSelectedObject(undefined); setSection('tables') } }} style={{ padding: '3px 10px', cursor: 'pointer', background: selected ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent' }}><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span></li> })}
              </ul>
              {namespaces.length === 0 && objectsError !== undefined && <div className="dc-error" style={{ padding: '4px 10px' }}>{errorText(objectsError)}</div>}
            </div>
          </section>
          <section className="dc-panel" style={{ flex: 1 }}>
            {selectedObject !== undefined ? (
              <ObjectDetailView key={`${namespace}.${selectedObject.kind}.${selectedObject.name}:${objectFocusNonce}`} tab={tab} target={target!} snapshot={snapshot} namespace={namespace} object={selectedObject} initialSection={objectInitialSection} onBack={() => { setSelectedObject(undefined); setObjectInitialSection('columns') }} />
            ) : (
              <>
                <TabList label="对象浏览分区" activeId={section} onSelect={(id) => setSection(id as 'tables' | 'routines' | 'sessions')} style={{ display: 'flex', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }} tabs={sectionTabs.map((item) => ({ id: item.id, label: item.label, extra: { 'data-dc-section': item.id } }))} />
                <div {...panelProps(section)} style={ui.scroll} data-dc-section-panel={section}>
                  {section === 'tables' && (
                    <>
                      <div style={{ padding: '4px 8px', display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input className="dc-input" style={{ maxWidth: 280 }} placeholder="在对象里查找：名称 / 类型" value={objectFilter} onChange={(event) => setObjectFilter(event.target.value)} aria-label="筛选对象" />
                        <span className="dc-muted">{displayedObjects.length} 个对象{objectsTruncated ? '（列表已截断）' : ''}</span>
                        {objectsLoading && <span className="dc-muted">正在读取…</span>}
                      </div>
                      {objectsError !== undefined && <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-tables-error="">{errorText(objectsError)}</div>}
                      {!objectsLoading && objects !== undefined && objects.length === 0 && <div className="dc-muted" style={{ padding: 10 }}>该命名空间没有表或视图。</div>}
                      {objects !== undefined && objects.length > 0 && displayedObjects.length === 0 && <div className="dc-muted" style={{ padding: 10 }}>没有匹配的对象</div>}
                      {displayedObjects.length > 0 && (
                        <table className="dc-table"><thead><tr><th className="dc-th">名称</th><th className="dc-th">类型</th><th className="dc-th">命名空间</th></tr></thead><tbody>
                          {displayedObjects.map((object) => <tr key={`${object.kind}.${object.schema ?? ''}.${object.name}`} tabIndex={0} style={{ cursor: 'pointer' }} onClick={() => { setObjectInitialSection('columns'); setObjectFocusNonce((value) => value + 1); setSelectedObject(object) }} onKeyDown={(event) => { if (event.key === 'Enter') { setObjectInitialSection('columns'); setObjectFocusNonce((value) => value + 1); setSelectedObject(object) } }} data-dc-object={object.name}><td className="dc-td dc-mono">{object.name}</td><td className="dc-td">{object.kind === 'table' ? '表' : object.kind === 'view' ? '视图' : object.kind === 'materialized-view' ? '物化视图' : object.kind}</td><td className="dc-td dc-muted">{object.schema ?? namespace}</td></tr>)}
                        </tbody></table>
                      )}
                    </>
                  )}
                  {section === 'routines' && <RoutinesView target={target!} namespace={namespace} snapshot={snapshot} />}
                  {section === 'sessions' && (
                    <div data-dc-sessions-panel="">
                      {sessionsError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }} data-dc-sessions-error="">{errorText(sessionsError)}</div>}
                      {sessionsLoading && sessions === undefined && <div className="dc-muted" style={{ padding: 10 }}>正在读取服务器会话…</div>}
                      {!sessionsLoading && sessionsError === undefined && sessions !== undefined && sessions.length === 0 && <div className="dc-muted" style={{ padding: 10 }}>当前没有可显示的服务器会话。</div>}
                      {sessions !== undefined && sessions.length > 0 && (
                        <table className="dc-table" data-dc-sessions="">
                          <thead><tr><th className="dc-th">Id</th><th className="dc-th">用户</th><th className="dc-th">库</th><th className="dc-th">命令</th><th className="dc-th">时间</th><th className="dc-th">状态</th><th className="dc-th">语句</th><th className="dc-th" /></tr></thead>
                          <tbody>{sessions.map((session) => (
                            <tr key={String(session.id)} data-dc-session={String(session.id)} data-dc-session-self={session.self === true ? '' : undefined}>
                              <td className="dc-td dc-mono">{String(session.id)}{session.self === true ? ' · 当前' : ''}</td>
                              <td className="dc-td">{session.user ?? '—'}{session.host === undefined ? '' : `@${session.host}`}</td>
                              <td className="dc-td dc-mono">{session.namespace ?? ''}</td>
                              <td className="dc-td">{session.command ?? ''}</td>
                              <td className="dc-td" style={{ textAlign: 'right' }}>{session.elapsedSeconds === undefined ? '—' : `${Math.round(session.elapsedSeconds)} 秒`}</td>
                              <td className="dc-td dc-muted" title={session.state ?? ''}>{session.state ?? ''}</td>
                              <td className="dc-td dc-mono" style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={session.statement ?? ''}>{session.statement ?? ''}</td>
                              <td className="dc-td"><button type="button" className="dc-btn dc-btn-danger" disabled={session.self === true} onClick={() => { setKillError(undefined); setKilling(session) }}
                                title={session.self === true ? '这是工作台自己的连接，不能在这里结束' : '结束这个服务器会话'} data-dc-session-kill={String(session.id)}>结束会话</button></td>
                            </tr>
                          ))}</tbody>
                        </table>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}
      {killing !== undefined && target !== undefined && (
        <ConfirmDialog title={`结束会话 ${String(killing.id)}？`} confirmLabel="结束会话" cancelLabel="取消" danger busy={killBusy}
          onConfirm={() => void confirmKill()} onCancel={() => { setKilling(undefined); setKillError(undefined) }}>
          <div>结束 {killing.user ?? '未知用户'}{killing.host === undefined ? '' : `@${killing.host}`} 的服务器会话（Id {String(killing.id)}）？</div>
          <div className="dc-muted">正在执行的语句会被中断、未提交的事务会回滚，此操作不可撤销。</div>
          {killError !== undefined && <div className="dc-error" role="alert" data-dc-session-kill-error="">{errorText(killError)}</div>}
        </ConfirmDialog>
      )}
    </div>
  )
}
