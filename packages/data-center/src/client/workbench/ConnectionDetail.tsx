/** Connection contents tab: namespace → objects → columns/indexes/keys/DDL/data, reading the v2 catalog through the cached catalog store. */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ObjectInfo, RoutineInfo, RoutineSource, ServerSession, SessionKillMode } from '@dsh-data-center/driver-sdk/wire'
import type { TargetRequest, TargetSnapshot } from '../../shared/types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { toUiError, type UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench, type DetailTab } from './bridge.ts'
import { useDescription, useNamespaces, useObjects, useTargetSnapshot } from './catalog-hooks.ts'
import { columnFactLines } from './cell-display.ts'
import {
  connectionAddress, detailNavLayoutKey, featureReason, filterObjects, isSupported, manifestFor, objectFactText, objectKindsIn, objectKindHasColumns, objectKindLabel,
  OBJECT_KIND_ORDER, parseDetailNav, serializeDetailNav, sessionKillModesOf, synonymJumpOf, targetFromConnection, targetKey, type DetailNav, type DetailSection,
} from './helpers.ts'
import { ConfirmDialog, copyText, cx, errorText, panelProps, TabList, ui } from './ui.tsx'
import { previewSelect } from './sql.ts'
import { GENERATED_KINDS, generateSql, type GeneratedKind } from './sql-generate.ts'
import { TableDataEditor } from './TableDataEditor.tsx'

type ObjectSection = 'columns' | 'indexes' | 'foreignKeys' | 'ddl' | 'data'

const OBJECT_SECTIONS: readonly ObjectSection[] = ['columns', 'indexes', 'foreignKeys', 'ddl', 'data']

/** The persisted object descriptor is untrusted layout data: only restore a recognized object kind. */
function navObject(nav: DetailNav | undefined): ObjectInfo | undefined {
  if (nav?.object === undefined || !(OBJECT_KIND_ORDER as readonly string[]).includes(nav.object.kind)) return undefined
  return { kind: nav.object.kind as ObjectInfo['kind'], name: nav.object.name, ...(nav.object.schema === undefined ? {} : { schema: nav.object.schema }) }
}

function navObjectSection(nav: DetailNav | undefined): ObjectSection {
  return nav?.objectSection !== undefined && OBJECT_SECTIONS.includes(nav.objectSection as ObjectSection)
    ? nav.objectSection as ObjectSection
    : 'columns'
}

/** The minimal per-connection location stored in the workspace layout map. */
function navOf(namespace: string, section: DetailSection, object: ObjectInfo | undefined, objectSection: ObjectSection): DetailNav {
  return {
    namespace, section,
    ...(object === undefined ? {} : {
      object: { kind: object.kind, name: object.name, ...(object.schema === undefined || object.schema === '' ? {} : { schema: object.schema }) },
      objectSection,
    }),
  }
}

function ObjectDetailView({ tab, target, snapshot, namespace, object, initialSection = 'columns', onBack, onSectionChange }: {
  readonly tab: DetailTab
  readonly target: TargetRequest
  readonly snapshot: TargetSnapshot
  readonly namespace: string
  readonly object: ObjectInfo
  readonly initialSection?: ObjectSection
  readonly onBack: () => void
  readonly onSectionChange: (section: ObjectSection) => void
}): ReactNode {
  const { commands, stores } = useWorkbench()
  const { editor } = stores
  const connections = useStoreSelector(stores.connections.store, (state) => state.connections)
  const drivers = useStoreSelector(stores.connections.store, (state) => state.drivers)
  const [ddl, setDdl] = useState<string>()
  const [ddlError, setDdlError] = useState<UiError>()
  const [section, setSection] = useState<ObjectSection>(initialSection)
  const [copied, setCopied] = useState(false)
  const [reload, setReload] = useState(0)
  const ref = useMemo(() => ({ namespace: object.schema === undefined || object.schema === '' ? (namespace === '' ? [] : [namespace]) : [object.schema], name: object.name, kind: object.kind }), [namespace, object.schema, object.name, object.kind])
  const description = useDescription(target, ref)
  useEffect(() => { setSection(initialSection) }, [initialSection, object.name])
  const described = description.value
  const ddlAvailable = described !== undefined && isSupported(snapshot.capabilities, FEATURE_SLICES.catalog.ddl)
  useEffect(() => {
    let cancelled = false
    setDdl(undefined); setDdlError(undefined)
    if (!ddlAvailable) return
    void commands.catalog.getDdl(target, ref).then((ddlText) => { if (!cancelled) setDdl(ddlText) }).catch((cause) => { if (!cancelled) setDdlError(toUiError(cause)) })
    return () => { cancelled = true }
  }, [commands, target, ref, ddlAvailable, reload, snapshot.catalogEpoch])

  const connection = connections.find((candidate) => candidate.id === tab.connectionId)
  const manifest = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)
  // Sequences, triggers and the like describe without columns. A synonym describes its base
  // object (the driver resolves it), so the described kind — not the synonym ref's kind — decides
  // whether the data tab and SQL skeleton apply.
  const effectiveKind = described?.kind ?? object.kind
  const hasColumns = objectKindHasColumns(effectiveKind)
  const viewData = (): void => {
    if (manifest === undefined) return
    editor.selectConnection(tab.connectionId)
    editor.openSqlInTab(previewSelect(manifest.authoring, ref.namespace, ref.name), t('数据 · {name}', { name: object.name }))
  }
  const openGenerated = (kind: GeneratedKind): void => {
    if (manifest === undefined || described === undefined) return
    try {
      const sql = generateSql(kind, manifest.authoring, described)
      editor.selectConnection(tab.connectionId)
      editor.openSqlInTab(sql, `${kind.toUpperCase()} · ${object.name}`)
    } catch (cause) {
      stores.ui.notify(t('无法生成 SQL：{message}', { message: cause instanceof Error ? cause.message : String(cause) }), { sticky: true })
    }
  }
  const indexKind = (kind: string): string => kind === 'primary' ? t('主键') : kind === 'unique' ? t('唯一') : kind === 'nonUnique' ? t('普通') : kind === 'fulltext' ? t('全文') : kind === 'spatial' ? t('空间') : kind
  // A sequence's numbers, a trigger's timing, a synonym's target: the one line of facts the driver attached to the object.
  const fact = objectFactText(object)
  const sections: readonly { readonly id: ObjectSection; readonly label: string; readonly enabled: boolean }[] = [
    { id: 'columns', label: t('列'), enabled: true }, { id: 'indexes', label: t('索引'), enabled: described !== undefined },
    { id: 'foreignKeys', label: t('外键'), enabled: described !== undefined }, { id: 'ddl', label: 'DDL', enabled: described !== undefined }, { id: 'data', label: t('数据'), enabled: described !== undefined && hasColumns },
  ]

  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-object-detail={object.name}>
      <div className="dc-header" style={{ flex: 'none' }}>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={onBack} title={t('返回对象列表')} data-dc-object-back="">← {namespace === '' ? t('对象') : namespace}</button>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${ref.namespace.join('.')}.${object.name}`}>{object.name}</span>
        <span className="dc-pill">{objectKindLabel(effectiveKind)}</span>
        {fact !== undefined && <span className="dc-pill" title={fact}><span style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis' }}>{fact}</span></span>}
        <span style={{ flex: 1 }} />
        <select className="dc-input" style={{ width: 'auto' }} aria-label={t('生成 SQL 骨架')} title={t('按当前对象描述生成 SQL 骨架并在新标签页打开（不自动执行）')} data-dc-generate-sql="" disabled={described === undefined || manifest === undefined || !hasColumns} defaultValue=""
          onChange={(event) => { const kind = event.target.value; event.target.value = ''; if (kind !== '') openGenerated(kind as GeneratedKind) }}>
          <option value="">{t('生成 SQL…')}</option>
          {GENERATED_KINDS.map((kind) => <option key={kind} value={kind}>{kind === 'select' ? t('SELECT 查询') : kind === 'insert' ? t('INSERT 插入') : kind === 'update' ? t('UPDATE 更新') : t('DELETE 删除')}</option>)}
        </select>
        <button type="button" className="dc-btn" onClick={viewData} disabled={described === undefined || !hasColumns} title={t('在新 SQL 标签中打开 SELECT *，由你确认后执行')} data-dc-view-data="">{t('查看数据')}</button>
        <button type="button" className="dc-btn" onClick={() => { stores.catalog.invalidate(target.connectionId); setReload((value) => value + 1) }} disabled={description.loading} title={t('刷新对象描述')} data-dc-object-refresh="">⟳</button>
      </div>
      {description.loading && described === undefined && <div className="dc-muted" style={{ padding: 10 }}>{t('正在读取对象结构…')}</div>}
      {description.error !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }}>{errorText(description.error)}</div>}
      {described !== undefined && (
        <>
          <TabList label={t('{name} 的详情分区', { name: object.name })} activeId={section} onSelect={(id) => { const next = id as ObjectSection; setSection(next); onSectionChange(next) }} style={{ display: 'flex', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}
            tabs={sections.filter((item) => item.enabled).map((item) => ({ id: item.id, label: item.label, extra: { 'data-dc-object-section': item.id } }))} />
          <div {...panelProps(tab.id)} style={ui.scroll} data-dc-object-section-panel={section}>
            {section === 'columns' && (
              <table className="dc-table"><thead><tr><th className="dc-th">{t('名称')}</th><th className="dc-th">{t('类型')}</th><th className="dc-th">{t('可空')}</th><th className="dc-th">{t('键')}</th><th className="dc-th">{t('标记')}</th><th className="dc-th">{t('可编辑')}</th><th className="dc-th">{t('注释')}</th><th className="dc-th">{t('默认值')}</th></tr></thead>
                <tbody>{described.columns.map((column) => {
                  // The name cell's hover text carries the column's facts (comment, default, precision, source) like the grid header does.
                  const facts = columnFactLines(column).join('\n')
                  const clip = { maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const
                  return (
                    <tr key={column.name} data-dc-object-column={column.name}>
                      <td className="dc-td dc-mono" title={facts === '' ? undefined : facts}>{column.name}</td>
                      <td className="dc-td">{column.logicalType} <span className="dc-muted">{column.nativeType}</span></td>
                      <td className="dc-td">{column.nullable ? t('是') : t('否')}</td>
                      <td className="dc-td">{described.rowIdentity.columns.includes(column.name) ? described.rowIdentity.kind : ''}</td>
                      <td className="dc-td dc-muted">{[column.generated ? t('生成列') : '', column.identity ? t('标识列') : ''].filter(Boolean).join(' · ') || '—'}</td>
                      <td className="dc-td">{column.editable ? t('是') : t('否')}</td>
                      <td className="dc-td dc-muted" style={clip} title={column.comment ?? ''}>{column.comment ?? ''}</td>
                      <td className="dc-td dc-mono dc-muted" style={clip} title={column.defaultValue ?? ''}>{column.defaultValue ?? ''}</td>
                    </tr>
                  )
                })}</tbody></table>
            )}
            {section === 'indexes' && (described.indexes.length === 0 ? <div className="dc-muted" style={{ padding: 10 }}>{t('该表没有索引。')}</div> : (
              <table className="dc-table"><thead><tr><th className="dc-th">{t('名称')}</th><th className="dc-th">{t('类型')}</th><th className="dc-th">{t('列')}</th><th className="dc-th">{t('方法')}</th></tr></thead><tbody>{described.indexes.map((index) => <tr key={index.name}><td className="dc-td dc-mono">{index.name}</td><td className="dc-td">{indexKind(index.kind)}{index.partial === true ? ` · ${t('部分索引')}` : ''}</td><td className="dc-td dc-mono">{index.columns.map((column) => column.direction !== undefined && column.direction !== 'none' ? `${column.name} ${column.direction.toUpperCase()}` : column.name).join(', ')}</td><td className="dc-td dc-muted">{index.method ?? '—'}</td></tr>)}</tbody></table>
            ))}
            {section === 'foreignKeys' && (described.foreignKeys.length === 0 ? <div className="dc-muted" style={{ padding: 10 }}>{t('该表没有外键。')}</div> : (
              <table className="dc-table"><thead><tr><th className="dc-th">{t('名称')}</th><th className="dc-th">{t('列')}</th><th className="dc-th">{t('引用')}</th></tr></thead><tbody>{described.foreignKeys.map((foreign) => <tr key={foreign.name}><td className="dc-td dc-mono">{foreign.name}</td><td className="dc-td dc-mono">{foreign.columns.join(', ')}</td><td className="dc-td dc-mono">{[...foreign.references.namespace, foreign.references.table].join('.')} ({foreign.references.columns.join(', ')})</td></tr>)}</tbody></table>
            ))}
            {section === 'ddl' && (ddlError !== undefined ? <div className="dc-error" role="alert" style={{ padding: 10 }}>{errorText(ddlError)}</div> : ddl === undefined ? <div className="dc-muted" style={{ padding: 10 }}>{described.columns.length === 0 ? t('没有 DDL。') : ddlAvailable ? t('正在读取 DDL…') : t('当前驱动未提供 DDL。')}</div> : <div style={{ padding: 10 }}><div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 4 }}><button type="button" className="dc-btn dc-btn-ghost" onClick={() => { void copyText(ddl).then((ok) => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1500) } }) }}>{copied ? t('已复制') : t('复制')}</button></div><pre className="dc-ddl">{ddl}</pre></div>)}
            {section === 'data' && <TableDataEditor key={described.ref.namespace.join('.') + described.ref.name} target={target} snapshot={snapshot} description={described} authoring={manifest?.authoring} />}
          </div>
        </>
      )}
    </div>
  )
}

function RoutinesView({ target, namespace, snapshot, reload }: { readonly target: TargetRequest; readonly namespace: string; readonly snapshot: TargetSnapshot; readonly reload: number }): ReactNode {
  const { commands } = useWorkbench()
  const [routines, setRoutines] = useState<readonly RoutineInfo[]>()
  const [error, setError] = useState<UiError>()
  const [source, setSource] = useState<RoutineSource>()
  const [sourceError, setSourceError] = useState<UiError>()
  const supported = isSupported(snapshot.capabilities, FEATURE_SLICES.catalog.routines)
  const scoped = useMemo(() => ({ ...target, namespace: namespace === '' ? [] : [namespace] }), [target, namespace])
  useEffect(() => {
    if (!supported) return
    let cancelled = false
    setRoutines(undefined); setError(undefined); setSource(undefined); setSourceError(undefined)
    void commands.catalog.listRoutines(scoped).then((items) => { if (!cancelled) setRoutines(items) }).catch((cause) => { if (!cancelled) setError(toUiError(cause)) })
    return () => { cancelled = true }
  }, [commands, scoped, supported, snapshot.generationId, snapshot.catalogEpoch, reload])
  const open = (routine: RoutineInfo): void => {
    setSourceError(undefined)
    void commands.catalog.getRoutineSource(scoped, { namespace: routine.namespace.length === 0 ? (namespace === '' ? [] : [namespace]) : routine.namespace, name: routine.name, kind: routine.kind })
      .then(setSource).catch((cause) => setSourceError(toUiError(cause)))
  }
  if (!supported) return <div className="dc-muted" style={{ padding: 10 }}>{t('当前驱动未提供过程 / 函数目录：{reason}', { reason: featureReason(snapshot.capabilities.features[FEATURE_SLICES.catalog.routines]) ?? t('未声明 catalog.routines') })}</div>
  if (source !== undefined) return <div style={{ padding: 10 }}><button type="button" className="dc-btn" onClick={() => setSource(undefined)}>← {t('返回过程列表')}</button><pre className="dc-ddl" style={{ marginTop: 8 }}>{source.source}</pre></div>
  return (
    <div>
      {error !== undefined && <div className="dc-error" style={{ padding: 8 }}>{errorText(error)}</div>}
      {sourceError !== undefined && <div className="dc-error" style={{ padding: 8 }}>{errorText(sourceError)}</div>}
      {routines === undefined && error === undefined ? <div className="dc-muted" style={{ padding: 10 }}>{t('正在读取…')}</div> : routines !== undefined && routines.length === 0 ? <div className="dc-muted" style={{ padding: 10 }}>{t('该命名空间没有存储过程或函数。')}</div> : (
        <table className="dc-table"><thead><tr><th className="dc-th">{t('名称')}</th><th className="dc-th">{t('类型')}</th><th className="dc-th">{t('签名')}</th></tr></thead><tbody>{routines?.map((routine) => <tr key={`${routine.kind}.${routine.namespace.join('.')}.${routine.name}.${routine.signature ?? ''}`} style={{ cursor: 'pointer' }} onClick={() => open(routine)}><td className="dc-td dc-mono">{routine.name}</td><td className="dc-td">{objectKindLabel(routine.kind)}</td><td className="dc-td dc-muted dc-mono">{routine.signature ?? ''}</td></tr>)}</tbody></table>
      )}
    </div>
  )
}

export function ConnectionDetail({ tab }: { readonly tab: DetailTab }): ReactNode {
  const { commands, stores } = useWorkbench()
  const { connections, editor, catalog, preferences } = stores
  const connection = useStoreSelector(connections.store, (state) => state.connections.find((candidate) => candidate.id === tab.connectionId))
  const drivers = useStoreSelector(connections.store, (state) => state.drivers)
  const sessions = useStoreSelector(connections.store, (state) => state.sessions)
  const connectingFlags = useStoreSelector(connections.store, (state) => state.connecting)
  const connectionErrors = useStoreSelector(connections.store, (state) => state.errors)
  const detailFocus = useStoreSelector(editor.store, (state) => state.detailFocus)
  const target = useMemo(() => (connection === undefined ? undefined : targetFromConnection(connection, drivers)), [connection, drivers])
  const snapshot = useTargetSnapshot(target)
  const snapshotError = useStoreSelector(catalog.store, (state) => (target === undefined ? undefined : state.snapshotErrors[targetKey(target)]))
  const loadingSnapshot = useStoreSelector(catalog.store, (state) => (target === undefined ? false : state.snapshotLoading[targetKey(target)] === true))
  const namespaces = useNamespaces(target)
  const session = connection === undefined ? undefined : sessions[connection.id]
  const connecting = connection !== undefined && session === undefined && connectingFlags[connection.id] === true
  const sessionError = connection === undefined ? undefined : connectionErrors[connection.id]
  const shownError = sessionError ?? snapshotError
  const manifest = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)
  const [pickedNamespace, setPickedNamespace] = useState<string | null>(null)
  const [objectFilter, setObjectFilter] = useState('')
  /** The selected type chip (`null` = every kind); it stacks with the text filter. */
  const [kindFilter, setKindFilter] = useState<string | null>(null)
  const [section, setSection] = useState<DetailSection>('tables')
  const [selectedObject, setSelectedObject] = useState<ObjectInfo>()
  const [objectInitialSection, setObjectInitialSection] = useState<ObjectSection>('columns')
  const [objectFocusNonce, setObjectFocusNonce] = useState(0)
  const [sessionsList, setSessionsList] = useState<readonly ServerSession[]>()
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState<UiError>()
  const [killing, setKilling] = useState<ServerSession>()
  /** The mode the pending dialog acts with: `cancel` stops the statement, `terminate` ends the session. */
  const [killMode, setKillMode] = useState<SessionKillMode>('terminate')
  const [killBusy, setKillBusy] = useState(false)
  const [killError, setKillError] = useState<UiError>()
  const [reload, setReload] = useState(0)
  const [navRestoredFor, setNavRestoredFor] = useState<string | undefined>(undefined)
  const connectionId = connection?.id
  const connectionRevision = connection?.revision
  const defaultNamespace = target?.namespace?.[0] ?? ''
  const namespace = pickedNamespace ?? (defaultNamespace !== '' ? defaultNamespace : namespaces.value?.[0] ?? '')
  const objects = useObjects(target ?? undefined, namespace)
  const catalogEpoch = snapshot?.catalogEpoch
  const generationId = snapshot?.generationId

  // Restore the connection's last detail location from the persisted layout map before writing anything back.
  useEffect(() => {
    if (connectionId === undefined) { setNavRestoredFor(undefined); return }
    const saved = parseDetailNav(preferences.store.get().layout[detailNavLayoutKey(connectionId)])
    setPickedNamespace(saved?.namespace ?? null)
    setSection(saved?.section ?? 'tables')
    setSelectedObject(navObject(saved))
    setObjectInitialSection(navObjectSection(saved))
    setObjectFilter('')
    setKindFilter(null)
    setObjectFocusNonce((value) => value + 1)
    setNavRestoredFor(connectionId)
  }, [connectionId, connectionRevision, preferences])
  useEffect(() => {
    if (detailFocus === undefined || detailFocus.connectionId !== connectionId) return
    setPickedNamespace(detailFocus.namespace)
    setSelectedObject(detailFocus.object)
    setObjectInitialSection(detailFocus.section)
    setObjectFocusNonce(detailFocus.nonce)
    setSection('tables'); setObjectFilter(''); setKindFilter(null)
  }, [detailFocus?.nonce, connectionId])
  // Do not persist before the restore ran (which would overwrite the saved location with defaults), and
  // wait until the fallback namespace has resolved when no namespace was explicitly picked.
  const namespaceResolved = pickedNamespace !== null || defaultNamespace !== '' || namespaces.value !== undefined
  useEffect(() => {
    if (connectionId === undefined || navRestoredFor !== connectionId || !namespaceResolved) return
    const raw = serializeDetailNav(navOf(namespace, section, selectedObject, objectInitialSection))
    if (preferences.store.get().layout[detailNavLayoutKey(connectionId)] === raw) return
    preferences.setLayoutValue(detailNavLayoutKey(connectionId), raw)
  }, [connectionId, navRestoredFor, namespaceResolved, namespace, section, selectedObject, objectInitialSection, preferences])
  const sessionsSupported = snapshot !== undefined && isSupported(snapshot.capabilities, FEATURE_SLICES.sessions.list)
  useEffect(() => {
    if (section !== 'sessions' || !sessionsSupported || target === undefined) return
    let cancelled = false
    setSessionsLoading(true); setSessionsError(undefined)
    void commands.catalog.listServerSessions(target).then((items) => { if (!cancelled) setSessionsList(items) })
      .catch((cause) => { if (!cancelled) setSessionsError(toUiError(cause)) })
      .finally(() => { if (!cancelled) setSessionsLoading(false) })
    return () => { cancelled = true }
  }, [commands, section, target, sessionsSupported, generationId, catalogEpoch, reload])
  const confirmKill = async (): Promise<void> => {
    if (killing === undefined || target === undefined) return
    const victim = killing
    const mode = killMode
    setKillBusy(true); setKillError(undefined)
    try {
      await commands.catalog.killServerSession(target, victim.id, mode)
      stores.ui.notify(mode === 'cancel' ? t('已取消会话 {id} 正在执行的查询。', { id: String(victim.id) }) : t('已结束服务器会话 {id}。', { id: victim.id }))
      setKilling(undefined); setReload((value) => value + 1)
    } catch (cause) { setKillError(toUiError(cause)) } finally { setKillBusy(false) }
  }
  const askKill = (serverSession: ServerSession, mode: SessionKillMode): void => { setKillError(undefined); setKillMode(mode); setKilling(serverSession) }
  const refresh = (): void => {
    if (connection === undefined) return
    setReload((value) => value + 1)
    void stores.refreshConnection(connection.id)
  }
  const pickNamespace = (name: string): void => { setPickedNamespace(name); setSelectedObject(undefined); setObjectInitialSection('columns'); setObjectFilter(''); setKindFilter(null); setSection('tables') }

  if (connection === undefined || target === undefined) return <div className="dc-panel" style={{ padding: 16 }}><div className="dc-error">{t('该连接已被删除，无法浏览对象。')}</div></div>
  const supported = snapshot !== undefined && isSupported(snapshot.capabilities, FEATURE_SLICES.catalog.browse)
  const listedObjects = objects.value?.items ?? []
  /** Type chips: the kinds this listing actually contains (a selected kind that vanished no longer filters). */
  const presentKinds = objectKindsIn(listedObjects)
  const activeKind = kindFilter !== null && presentKinds.includes(kindFilter) ? kindFilter : undefined
  const displayedObjects = filterObjects(listedObjects, objectFilter, activeKind === undefined ? undefined : [activeKind])
  /** A row opens its detail; a synonym row opens the object it points to (a database link cannot be followed). */
  const openObject = (object: ObjectInfo): void => {
    const jump = synonymJumpOf(object, listedObjects)
    if (jump?.kind === 'dblink') { stores.ui.notify(t('指向数据库链路，无法跳转')); return }
    setObjectInitialSection('columns'); setObjectFocusNonce((value) => value + 1); setSelectedObject(jump?.kind === 'object' ? jump.object : object)
  }
  /** `session.kill` modes the product supports; unknown → only `terminate`, the mode every product has. */
  const killModes: readonly SessionKillMode[] = sessionKillModesOf(snapshot?.capabilities.features[FEATURE_SLICES.sessions.kill]) ?? ['terminate']
  const blockersOf = (ids: readonly (string | number)[] | undefined): string => (ids ?? [])
    .map((id) => sessionsList?.find((candidate) => String(candidate.id) === String(id)))
    .filter((blocker): blocker is ServerSession => blocker !== undefined)
    .map((blocker) => `${blocker.user ?? ''}${blocker.host === undefined ? '' : `@${blocker.host}`} · ${blocker.statement ?? ''}`)
    .join('\n')
  const objectsTruncated = objects.value?.truncated === true
  const objectsError = namespaces.error ?? objects.error
  const objectsLoading = namespaces.loading || objects.loading
  const sectionTabs: readonly { readonly id: 'tables' | 'routines' | 'sessions'; readonly label: string }[] = [
    { id: 'tables', label: namespace === '' ? t('表') : `${t('表')} · ${namespace}` },
    ...(snapshot !== undefined && isSupported(snapshot.capabilities, FEATURE_SLICES.catalog.routines) ? [{ id: 'routines' as const, label: t('过程') }] : []),
    ...(sessionsSupported && snapshot !== undefined && isSupported(snapshot.capabilities, FEATURE_SLICES.sessions.kill) ? [{ id: 'sessions' as const, label: t('会话') }] : []),
  ]
  const address = connectionAddress(connection, drivers)
  const namespaceLabel = manifest?.namespaces[0]?.label
  const namespaceTitle = namespaceLabel === undefined ? t('库') : typeof namespaceLabel === 'string' ? namespaceLabel : namespaceLabel.zh ?? namespaceLabel.en ?? t('库')
  const namespaceCount = namespaces.value?.length ?? 0
  // The two modes say different things: `cancel` keeps the session (and is not a destructive confirm), `terminate` ends it for good.
  const killDialog = killing === undefined ? undefined : (() => {
    const who = { user: killing.user ?? t('未知用户'), host: killing.host === undefined ? '' : `@${killing.host}`, id: String(killing.id) }
    const close = (): void => { setKilling(undefined); setKillError(undefined) }
    const error = killError === undefined ? undefined : <div className="dc-error" role="alert" data-dc-session-kill-error="">{errorText(killError)}</div>
    return killMode === 'cancel' ? (
      <ConfirmDialog title={t('取消会话 {id} 的查询？', { id: who.id })} confirmLabel={t('取消查询')} cancelLabel={t('关闭')} busy={killBusy} onConfirm={() => void confirmKill()} onCancel={close}>
        <div>{t('取消 {user}{host} 的服务器会话（Id {id}）正在执行的查询？', who)}</div>
        <div className="dc-muted">{t('只中断这条会话正在执行的语句，会话保留。')}</div>
        {error}
      </ConfirmDialog>
    ) : (
      <ConfirmDialog title={t('断开会话 {id}？', { id: who.id })} confirmLabel={t('断开会话')} cancelLabel={t('取消')} danger busy={killBusy} onConfirm={() => void confirmKill()} onCancel={close}>
        <div>{t('结束 {user}{host} 的服务器会话（Id {id}）？', who)}</div>
        <div className="dc-muted">{t('结束会话，未提交事务回滚，不可撤销。')}</div>
        {error}
      </ConfirmDialog>
    )
  })()

  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-connection-detail={connection.id} data-dc-connection-state={connecting ? 'connecting' : session !== undefined ? 'connected' : shownError !== undefined ? 'error' : 'disconnected'}>
      <div className="dc-header" style={{ flex: 'none' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${connection.name} · ${address}`}>{connection.name} · {address}</span>
        {snapshot !== undefined && <span className="dc-muted">{snapshot.capabilities.serverVersion}</span>}
        <span style={{ flex: 1 }} />
        {/* The label is the connection's own state; a failed default-target read is reported in the box below, not as "连接失败". */}
        <span className={sessionError !== undefined ? 'dc-error' : 'dc-muted'} data-dc-connection-state-label="">{connecting ? t('连接中…') : session !== undefined ? t('已连接') : sessionError !== undefined ? t('连接失败') : t('未连接')}</span>
        {session !== undefined
          ? <button type="button" className="dc-btn" onClick={() => { void connections.disconnect(connection.id) }} data-dc-connection-disconnect="">{t('断开')}</button>
          : <button type="button" className="dc-btn" onClick={() => { void connections.connect(connection.id) }} disabled={connecting} data-dc-connection-connect="">{connecting ? t('连接中…') : t('连接')}</button>}
        <button type="button" className="dc-btn" onClick={refresh} disabled={loadingSnapshot || connecting} title={t('刷新连接状态与对象目录')} aria-label={t('刷新对象目录')} data-dc-connection-refresh="">⟳</button>
      </div>
      {shownError !== undefined && (
        <div className={session !== undefined && sessionError === undefined ? 'dc-warn' : 'dc-error'} role={session !== undefined && sessionError === undefined ? 'status' : 'alert'} style={{ padding: '4px 10px' }} data-dc-connection-error="">
          {session !== undefined && sessionError === undefined ? t('已连接，但读取该连接的默认目标失败：{message}', { message: errorText(shownError) }) : errorText(shownError)}
        </div>
      )}
      {session === undefined && !connecting && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }} data-dc-connection-disconnected="">{t('当前未连接。空闲保留的浏览会话会自动释放；点「连接」或运行 SQL 时再按需建立新连接。')}</div>}
      {loadingSnapshot && snapshot === undefined && <div style={{ ...ui.scroll, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-label-tertiary)' }}>{t('正在读取连接能力…')}</div>}
      {snapshot !== undefined && !supported && <div className="dc-muted" style={{ padding: 12 }}>{t('当前驱动不提供对象目录：{reason}', { reason: featureReason(snapshot.capabilities.features[FEATURE_SLICES.catalog.browse]) ?? t('未声明 catalog.browse') })}</div>}
      {snapshot !== undefined && supported && (
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <section style={{ width: 200, flex: 'none', borderRight: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', display: 'flex', flexDirection: 'column', minHeight: 0 }} data-dc-databases="">
            <div className="dc-header" style={{ paddingBottom: 4, paddingTop: 6 }}>{namespaceTitle}{namespaceCount === 0 ? '' : ` (${namespaceCount})`}</div>
            <div style={ui.scroll}>
              {namespaceCount === 0 && objectsLoading && <div className="dc-muted" style={{ padding: '4px 10px' }}>{t('正在读取…')}</div>}
              <ul role="listbox" aria-label={t('命名空间列表')} style={{ listStyle: 'none', margin: 0, padding: 0 }} data-dc-database-list="">
                {(namespaces.value ?? []).map((name) => { const selected = name === namespace; return <li key={name} role="option" aria-selected={selected} tabIndex={selected ? 0 : -1} data-dc-database={name} onMouseDown={() => pickNamespace(name)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pickNamespace(name) } }} style={{ padding: '3px 10px', cursor: 'pointer', background: selected ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent' }}><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span></li> })}
              </ul>
              {namespaceCount === 0 && namespaces.error !== undefined && <div className="dc-error" style={{ padding: '4px 10px' }}>{errorText(namespaces.error)}</div>}
            </div>
          </section>
          <section className="dc-panel" style={{ flex: 1 }}>
            {selectedObject !== undefined ? (
              <ObjectDetailView key={`${namespace}.${selectedObject.kind}.${selectedObject.name}:${objectFocusNonce}`} tab={tab} target={target} snapshot={snapshot} namespace={namespace} object={selectedObject} initialSection={objectInitialSection} onBack={() => { setSelectedObject(undefined); setObjectInitialSection('columns') }} onSectionChange={setObjectInitialSection} />
            ) : (
              <>
                <TabList label={t('对象浏览分区')} activeId={section} onSelect={(id) => setSection(id as DetailSection)} style={{ display: 'flex', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }} tabs={sectionTabs.map((item) => ({ id: item.id, label: item.label, extra: { 'data-dc-section': item.id } }))} />
                <div {...panelProps(section)} style={ui.scroll} data-dc-section-panel={section}>
                  {section === 'tables' && (
                    <>
                      <div style={{ padding: '4px 8px', display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input className="dc-input" style={{ maxWidth: 280 }} placeholder={t('在对象里查找：名称 / 类型')} value={objectFilter} onChange={(event) => setObjectFilter(event.target.value)} aria-label={t('筛选对象')} />
                        <span className="dc-muted">{t('{count} 个对象', { count: displayedObjects.length })}{objectsTruncated ? t('（列表已截断）') : ''}</span>
                        {objectsLoading && <span className="dc-muted">{t('正在读取…')}</span>}
                      </div>
                      {objectsError !== undefined && <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-tables-error="">{errorText(objectsError)}</div>}
                      {listedObjects.length > 0 && presentKinds.length > 1 && (
                        <div style={{ padding: '0 8px 4px', display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }} data-dc-object-kind-filter="">
                          {[{ kind: undefined, count: listedObjects.length, label: t('全部') }, ...presentKinds.map((kind) => ({ kind, count: listedObjects.filter((object) => object.kind === kind).length, label: objectKindLabel(kind) }))]
                            .map((chip) => { const selected = chip.kind === activeKind; return (
                              <button type="button" key={chip.kind ?? 'all'} className={cx('dc-pill', 'dc-pill-button', selected && 'dc-tab-active')} aria-pressed={selected} data-dc-object-kind-chip={chip.kind ?? 'all'}
                                style={{ padding: '1px 8px' }} onClick={() => setKindFilter(chip.kind ?? null)}>{chip.label} <span className="dc-muted">{chip.count}</span></button>
                            ) })}
                        </div>
                      )}
                      {!objectsLoading && objects.value !== undefined && displayedObjects.length === 0 && objectFilter.trim() === '' && activeKind === undefined && <div className="dc-muted" style={{ padding: 10 }}>{t('该命名空间没有对象。')}</div>}
                      {listedObjects.length > 0 && displayedObjects.length === 0 && <div className="dc-muted" style={{ padding: 10 }}>{t('没有匹配的对象')}</div>}
                      {displayedObjects.length > 0 && (
                        <table className="dc-table"><thead><tr><th className="dc-th">{t('名称')}</th><th className="dc-th">{t('类型')}</th><th className="dc-th">{t('说明')}</th><th className="dc-th">{t('命名空间')}</th><th className="dc-th">{t('行数估算')}</th><th className="dc-th">{t('注释')}</th></tr></thead><tbody>
                          {displayedObjects.map((object) => {
                            // The row estimate is a table fact: sequences, triggers, routines and the like leave the cell empty even if a number came along.
                            const fact = objectFactText(object)
                            return <tr key={`${object.kind}.${object.schema ?? ''}.${object.name}`} tabIndex={0} style={{ cursor: 'pointer' }} onClick={() => openObject(object)} onKeyDown={(event) => { if (event.key === 'Enter') openObject(object) }}
                              data-dc-object={object.name} data-dc-object-kind={object.kind} data-dc-object-target={object.kind === 'synonym' && fact !== undefined ? fact : undefined}>
                              <td className="dc-td dc-mono">{object.name}</td>
                              <td className="dc-td">{objectKindLabel(object.kind)}</td>
                              <td className="dc-td dc-muted" style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={fact ?? ''}>{fact ?? ''}</td>
                              <td className="dc-td dc-muted">{object.schema ?? namespace}</td>
                              <td className="dc-td" style={{ textAlign: 'right' }}>{object.kind !== 'table' || object.rowsEstimate === undefined ? '' : `≈${object.rowsEstimate.toLocaleString()}`}</td>
                              <td className="dc-td dc-muted" style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={object.comment ?? ''}>{object.comment ?? ''}</td>
                            </tr>
                          })}
                        </tbody></table>
                      )}
                    </>
                  )}
                  {section === 'routines' && <RoutinesView target={target} namespace={namespace} snapshot={snapshot} reload={reload} />}
                  {section === 'sessions' && (
                    <div data-dc-sessions-panel="">
                      {sessionsError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }} data-dc-sessions-error="">{errorText(sessionsError)}</div>}
                      {sessionsLoading && sessionsList === undefined && <div className="dc-muted" style={{ padding: 10 }}>{t('正在读取服务器会话…')}</div>}
                      {!sessionsLoading && sessionsError === undefined && sessionsList !== undefined && sessionsList.length === 0 && <div className="dc-muted" style={{ padding: 10 }}>{t('当前没有可显示的服务器会话。')}</div>}
                      {sessionsList !== undefined && sessionsList.length > 0 && (
                        <table className="dc-table" data-dc-sessions="">
                          <thead><tr><th className="dc-th">Id</th><th className="dc-th">{t('用户')}</th><th className="dc-th">{t('库')}</th><th className="dc-th">{t('命令')}</th><th className="dc-th">{t('时间')}</th><th className="dc-th">{t('状态')}</th><th className="dc-th">{t('等待')}</th><th className="dc-th">{t('被阻塞')}</th><th className="dc-th">{t('语句')}</th><th className="dc-th" /></tr></thead>
                          <tbody>{sessionsList.map((serverSession) => {
                            const own = serverSession.self === true
                            const blockedBy = serverSession.blockedBy ?? []
                            // The blocker's hover text names the blocking sessions where the listing knows them.
                            const blockTitle = blockersOf(serverSession.blockedBy)
                            return (
                              <tr key={String(serverSession.id)} data-dc-session={String(serverSession.id)} data-dc-session-self={own ? '' : undefined}>
                                <td className="dc-td dc-mono">{String(serverSession.id)}{own ? ` · ${t('当前')}` : ''}</td>
                                <td className="dc-td">{serverSession.user ?? '—'}{serverSession.host === undefined ? '' : `@${serverSession.host}`}</td>
                                <td className="dc-td dc-mono">{serverSession.namespace ?? ''}</td>
                                <td className="dc-td">{serverSession.command ?? ''}</td>
                                <td className="dc-td" style={{ textAlign: 'right' }}>{serverSession.elapsedSeconds === undefined ? '—' : t('{seconds} 秒', { seconds: Math.round(serverSession.elapsedSeconds) })}</td>
                                <td className="dc-td dc-muted" title={serverSession.state ?? ''}>{serverSession.state ?? ''}</td>
                                <td className="dc-td dc-muted" style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={serverSession.waitEvent ?? ''} data-dc-session-wait={serverSession.waitEvent ?? ''}>{serverSession.waitEvent == null || serverSession.waitEvent === '' ? '—' : serverSession.waitEvent}</td>
                                <td className="dc-td dc-mono" style={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={blockTitle} data-dc-session-blocked-by={blockedBy.map(String).join(',')}>{blockedBy.length === 0 ? '—' : blockedBy.join(', ')}</td>
                                <td className="dc-td dc-mono" style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={serverSession.statement ?? ''}>{serverSession.statement ?? ''}</td>
                                <td className="dc-td">
                                  <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
                                    {killModes.includes('cancel') && <button type="button" className="dc-btn dc-btn-ghost" disabled={own} onClick={() => askKill(serverSession, 'cancel')}
                                      title={own ? t('这是工作台自己的连接，不能在这里结束') : t('只中断这条会话正在执行的语句，会话保留。')} data-dc-session-cancel={String(serverSession.id)}>{t('取消查询')}</button>}
                                    {killModes.includes('terminate') && <button type="button" className="dc-btn dc-btn-danger" disabled={own} onClick={() => askKill(serverSession, 'terminate')}
                                      title={own ? t('这是工作台自己的连接，不能在这里结束') : t('结束这个服务器会话')} data-dc-session-kill={String(serverSession.id)}>{t('断开会话')}</button>}
                                  </div>
                                </td>
                              </tr>
                            )
                          })}</tbody>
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
      {killDialog}
    </div>
  )
}
