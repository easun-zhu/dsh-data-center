/**
 * Editor tabs: SQL tabs (restored CodeMirror 6) from the v2 workspace plus ephemeral
 * connection-browser tabs. Schema completion comes from the catalog store's de-duplicated
 * `useCompletion`, so switching tabs never repeats the namespace/object burst and columns stay lazy. The header
 * also carries the history / tasks toggles: the result area only exists once a tab has something
 * to show, so these overlays must be reachable from a fresh, empty tab as well.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { t } from '../i18n.ts'
import { toUiError } from '../api.ts'
import { useStoreSelector } from '../store/react.ts'
import { selectActiveDetail, selectActiveSqlTab } from '../store/editorStore.ts'
import { selectActiveForTab } from '../store/transactionStore.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { useWorkbench } from './bridge.ts'
import { useCompletion } from './catalog-hooks.ts'
import { ConnectionDetail } from './ConnectionDetail.tsx'
import { editorTabLabel, editorTabName, isSupported, manifestFor } from './helpers.ts'
import {
  hasSqlCompletionObject, matchSqlNamespace, resolveSqlObject, sqlObjectLookups, sqlObjectOf, type SqlIdentifier,
} from './sql-navigation.ts'
import { errorText, Modal, panelProps, TabList, ui, type TabItem } from './ui.tsx'
import { useChunk } from '../use-chunk.ts'
import { splitEditorTabs } from './editor-tabs.ts'
import type { SqlTableReference } from './sql-completion.ts'

export function EditorArea(): ReactNode {
  const { stores } = useWorkbench()
  const { editor, transactions, runs, connections } = stores
  const tabs = useStoreSelector(editor.store, (state) => state.tabs)
  const detailTabs = useStoreSelector(editor.store, (state) => state.detailTabs)
  const activeSqlTab = useStoreSelector(editor.store, selectActiveSqlTab)
  const activeDetail = useStoreSelector(editor.store, selectActiveDetail)
  // CodeMirror + language packages live in a separate chunk loaded on first SQL tab.
  const editorChunk = useChunk('editor', activeDetail === undefined && activeSqlTab !== undefined)
  const transactionList = useStoreSelector(transactions.store, (state) => state.transactions)
  const tabErrors = useStoreSelector(runs.store, (state) => state.errors)
  const savingScript = useStoreSelector(stores.scripts.store, (state) => state.saving)
  const overlay = useStoreSelector(stores.ui.store, (state) => state.overlay)
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const drivers = useStoreSelector(connections.store, (state) => state.drivers)
  const target = activeDetail === undefined ? activeSqlTab?.targetRef : undefined
  // Best-effort schema completion: cached per target, gated by catalog.browse, never blocks editing.
  const completion = useCompletion(target)
  const targetConnection = target === undefined ? undefined : connectionList.find((candidate) => candidate.id === target.connectionId)
  const profile = targetConnection === undefined ? undefined : manifestFor(drivers, targetConnection.driverId, targetConnection.productId)?.authoring
  const [closing, setClosing] = useState<{ readonly id: string; readonly title: string }>()
  const [closingBusy, setClosingBusy] = useState(false)
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  const tabOverflow = useRef<HTMLDivElement>(null)
  const tabOverflowButton = useRef<HTMLButtonElement>(null)
  const closingError = closing === undefined ? undefined : tabErrors[closing.id]
  const activeId = activeDetail?.id ?? activeSqlTab?.id
  const navigationSequence = useRef(0)

  useEffect(() => {
    if (!tabMenuOpen) return
    const pointer = (event: PointerEvent): void => {
      if (tabOverflow.current?.contains(event.target as Node) !== true) setTabMenuOpen(false)
    }
    const key = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setTabMenuOpen(false)
      tabOverflowButton.current?.focus()
    }
    document.addEventListener('pointerdown', pointer, true)
    window.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', pointer, true)
      window.removeEventListener('keydown', key)
    }
  }, [tabMenuOpen])

  useEffect(() => { setTabMenuOpen(false) }, [activeId])

  // Ctrl/Cmd+S saves the active SQL tab as a script from anywhere in the workbench and suppresses
  // the browser's own "save page"; while a dialog is open the shortcut stays with the dialog.
  useEffect(() => {
    const key = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing) return
      if (event.key.toLowerCase() !== 's') return
      event.preventDefault()
      if (document.querySelector('[data-dc-modal-card]') !== null) return
      const state = editor.store.get()
      const tab = state.activeDetailId === undefined ? selectActiveSqlTab(state) : undefined
      if (tab !== undefined) void stores.scripts.requestSave(tab.id)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [editor, stores])

  const onClose = (id: string): void => {
    if (detailTabs.some((tab) => tab.id === id)) editor.closeDetail(id)
    else if (selectActiveForTab(transactionList, id) !== undefined) setClosing({ id, title: tabs.find((tab) => tab.id === id)?.title ?? 'SQL' })
    else editor.closeTab(id)
  }
  const onSelect = (id: string): void => {
    if (detailTabs.some((tab) => tab.id === id)) editor.activateDetail(id)
    else editor.activateTab(id)
  }
  const closeWithTransaction = async (action: 'commit' | 'rollback'): Promise<void> => {
    if (closing === undefined) return
    setClosingBusy(true)
    try {
      if (await (action === 'commit' ? transactions.commit(closing.id) : transactions.rollback(closing.id))) { editor.closeTab(closing.id); setClosing(undefined) }
    } finally { setClosingBusy(false) }
  }
  const defaultSqlSchema = target?.namespace?.[0] || completion.value?.defaultSchema || ''
  const loadColumns = useCallback(async (ref: SqlTableReference): Promise<readonly string[]> => {
    if (target === undefined) return []
    const schema = ref.schema ?? defaultSqlSchema
    const objects = completion.value?.objects ?? []
    const sameSchema = (candidate: { readonly schema?: string }): boolean => {
      const actual = candidate.schema ?? defaultSqlSchema
      if (actual === schema) return true
      return ref.schemaQuoted !== true && actual.toLowerCase() === schema.toLowerCase()
    }
    const known = objects.find((object) => object.name === ref.name && sameSchema(object))
      ?? (ref.nameQuoted === true ? undefined : objects.find((object) => object.name.toLowerCase() === ref.name.toLowerCase() && sameSchema(object)))
    const description = await stores.catalog.describe(target, {
      namespace: schema === '' ? [] : [schema],
      name: known?.name ?? ref.name,
      ...(known === undefined ? {} : { kind: known.kind }),
    })
    return description.object.columns.map((column) => column.name)
  }, [target, defaultSqlSchema, completion.value, stores.catalog])
  const canNavigateObject = (identifier: SqlIdentifier): boolean => completion.value !== undefined
    && hasSqlCompletionObject(identifier, defaultSqlSchema, completion.value.namespace)
  const openSqlObject = async (identifier: SqlIdentifier): Promise<void> => {
    if (target === undefined || targetConnection === undefined) return
    const sequence = ++navigationSequence.current
    const loadedSchema = defaultSqlSchema || completion.value?.defaultSchema || ''
    if (completion.value !== undefined && loadedSchema !== '') {
      for (const lookup of sqlObjectLookups(identifier, loadedSchema)) {
        const sameSchema = lookup.schema === loadedSchema
          || (!lookup.schemaQuoted && lookup.schema.toLowerCase() === loadedSchema.toLowerCase())
        if (!sameSchema) continue
        const known = sqlObjectOf(completion.value.objects, lookup.name)
        if (known !== undefined) {
          stores.editor.openObjectDetail(target.connectionId, known, 'columns', loadedSchema)
          return
        }
      }
    }
    try {
      if (stores.connections.sessionOf(target.connectionId) === undefined
          && !(await stores.connections.connect(target.connectionId, target.expectedRevision))) return
      const snapshot = await stores.catalog.ensureSnapshot(target)
      if (!isSupported(snapshot.capabilities, FEATURE_SLICES.catalog.browse)) return
      const namespaces = await stores.catalog.namespaces(target)
      const schema = defaultSqlSchema || namespaces[0] || ''
      const resolved = await resolveSqlObject(identifier, schema, async (lookup) => {
        const namespace = matchSqlNamespace(namespaces, lookup)
        if (namespace === undefined) return undefined
        const listed = await stores.catalog.objects(target, namespace)
        return { namespace, objects: listed.items }
      })
      if (sequence !== navigationSequence.current || resolved === undefined) return
      stores.editor.openObjectDetail(target.connectionId, resolved.object, 'columns', resolved.namespace)
    } catch (cause) {
      if (sequence === navigationSequence.current) stores.ui.notifyError(toUiError(cause), { sticky: true })
    }
  }
  interface EditorTabEntry {
    readonly id: string
    readonly kind: 'sql' | 'connection'
    readonly name: string
    readonly caption: string
    readonly dirty: boolean
    readonly transactionCount?: number
    readonly item: TabItem
  }
  const editorTabEntries: readonly EditorTabEntry[] = [
    ...tabs.map((tab): EditorTabEntry => {
      const transaction = selectActiveForTab(transactionList, tab.id)
      const name = editorTabName(tab)
      const dirty = tab.scriptPath !== undefined && tab.dirty === true
      return {
        id: tab.id, kind: 'sql', name, caption: editorTabLabel(tab), dirty, ...(transaction === undefined ? {} : { transactionCount: transaction.statementCount }),
        item: {
          id: tab.id, title: editorTabLabel(tab), closeLabel: t('关闭 {title}', { title: name }), extra: { 'data-dc-tab-id': tab.id, 'data-dc-tab-kind': 'sql', 'data-dc-tab-dirty': dirty ? '' : undefined },
          label: (
            <>
              <span className="dc-tab-title" data-dc-tab-kind="sql">{name}</span>
              {dirty && <span className="dc-tab-dirty">*</span>}
            </>
          ),
          badge: transaction === undefined ? undefined : <span className="dc-tab-badge" title={t('事务：{count} 条语句', { count: transaction.statementCount })} data-dc-tab-tx="active" style={{ fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 3px)', color: 'var(--dsw-alias-state-business-primary)' }}><span className="dc-vh">{t('事务中')}</span>●</span>,
        },
      }
    }),
    ...detailTabs.map((tab): EditorTabEntry => ({
      id: tab.id, kind: 'connection', name: tab.title, caption: tab.title, dirty: false,
      item: { id: tab.id, title: tab.title, label: <span className="dc-tab-title" data-dc-tab-kind="connection">{tab.title}</span>, closeLabel: t('关闭 {title}', { title: tab.title }), extra: { 'data-dc-tab-id': tab.id, 'data-dc-tab-kind': 'connection' } },
    })),
  ]
  const splitTabs = splitEditorTabs(editorTabEntries, activeId)
  const tabItems = splitTabs.visible.map((entry) => entry.item)
  const hiddenTabs = splitTabs.hidden
  useEffect(() => {
    if (hiddenTabs.length === 0) setTabMenuOpen(false)
  }, [hiddenTabs.length])
  return (
    <div className="dc-panel" style={{ flex: 1, minHeight: 120 }} data-dc-editor="">
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }} data-dc-editor-tabs-row="">
        <button type="button" className="dc-btn dc-btn-ghost" style={{ flex: 'none' }} onClick={() => { editor.createTab(connections.connectionOf(editor.store.get().selectedConnectionId)) }} title={t('新建 SQL 标签')} aria-label={t('新建 SQL 标签')} data-dc-editor-add="">+</button>
        <TabList label={t('编辑器标签')} activeId={activeId} onSelect={onSelect} onClose={onClose}
          className="dc-editor-tabs" style={{ display: 'flex', alignItems: 'center', alignContent: 'flex-start', gap: 2, rowGap: 2, flex: '1 1 160px', minWidth: 0, flexWrap: 'wrap', overflow: 'visible' }} tabs={tabItems} />
        {hiddenTabs.length > 0 && (
          <div className="dc-tab-overflow" ref={tabOverflow}>
            <button ref={tabOverflowButton} type="button" className="dc-btn dc-btn-ghost dc-tab-overflow-button" aria-haspopup="menu" aria-expanded={tabMenuOpen}
              aria-controls="dc-editor-tab-overflow-menu" aria-label={t('还有 {count} 个隐藏的标签', { count: hiddenTabs.length })} title={t('还有 {count} 个隐藏的标签', { count: hiddenTabs.length })}
              onClick={() => setTabMenuOpen((open) => !open)} data-dc-editor-overflow="">
              <span aria-hidden="true">▾</span><span data-dc-editor-overflow-count="">{hiddenTabs.length}</span>
            </button>
            {tabMenuOpen && (
              <div id="dc-editor-tab-overflow-menu" role="menu" aria-label={t('隐藏的标签')} className="dc-tab-overflow-menu" data-dc-editor-overflow-menu="">
                {hiddenTabs.map((tab) => (
                  <button key={tab.id} type="button" role="menuitem" className="dc-tab-overflow-item" title={tab.caption}
                    onClick={() => { onSelect(tab.id); setTabMenuOpen(false) }} data-dc-editor-overflow-item={tab.id}>
                    <span className="dc-tab-overflow-kind" data-dc-tab-kind={tab.kind}>{tab.kind === 'connection' ? t('连接') : 'SQL'}</span>
                    <span className="dc-tab-overflow-name" data-dc-editor-overflow-title="">{tab.name}</span>
                    {tab.dirty && <span className="dc-tab-dirty">*</span>}
                    {tab.transactionCount !== undefined && <span className="dc-tab-overflow-tx" title={t('事务：{count} 条语句', { count: tab.transactionCount })}>●</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { if (activeSqlTab !== undefined) void stores.scripts.requestSave(activeSqlTab.id) }}
          disabled={activeSqlTab === undefined || savingScript} title={t('保存当前标签到脚本文件夹（Ctrl+S）')} aria-label={t('保存当前标签')} data-dc-editor-save="">{t('保存')}</button>
        {activeSqlTab !== undefined && (
          <>
            <button type="button" className={`dc-btn dc-btn-ghost${overlay === 'history' ? ' dc-tab-active' : ''}`} style={{ padding: '0 8px' }} aria-pressed={overlay === 'history'} onClick={() => stores.ui.toggleOverlay('history')} title={t('你手动运行过的 SQL（本机存储；在设置里可关闭或清空）')} data-dc-history-toggle="">{t('历史')}</button>
            <button type="button" className={`dc-btn dc-btn-ghost${overlay === 'tasks' ? ' dc-tab-active' : ''}`} style={{ padding: '0 8px' }} aria-pressed={overlay === 'tasks'} onClick={() => stores.ui.toggleOverlay('tasks')} title={t('导出任务与产物（Host 后台任务）')} data-dc-tasks-toggle="">{t('任务')}</button>
          </>
        )}
      </div>
      {activeDetail === undefined && activeSqlTab === undefined ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }} data-dc-editor-empty="">
          <span className="dc-muted">{t('还没有打开的 SQL 标签')}</span>
          <button type="button" className="dc-btn" onClick={() => { editor.createTab(connections.connectionOf(editor.store.get().selectedConnectionId)) }} data-dc-editor-new="">{t('新建 SQL')}</button>
        </div>
      ) : (
        <div {...panelProps(activeId ?? 'none')} style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }} data-dc-tab-panel={activeId}>
          {activeDetail !== undefined ? <ConnectionDetail tab={activeDetail} /> : activeSqlTab !== undefined ? (
            editorChunk.module !== undefined ? (
              <editorChunk.module.SqlEditor key={activeSqlTab.id} value={activeSqlTab.text} ariaLabel={t('SQL 编辑器：{title}', { title: activeSqlTab.title })}
                profile={profile} namespace={completion.value?.namespace} defaultSchema={completion.value?.defaultSchema} loadColumns={loadColumns}
                placeholder={t('在此输入 SQL；多条语句以分号分隔，逐条执行')}
                onChange={(text) => editor.setText(activeSqlTab.id, text)}
                onSelection={(from, to) => editor.updateSelection(activeSqlTab.id, from, to)}
                restoredState={editor.viewStateOf(activeSqlTab.id)}
                onSaveState={(state) => editor.saveViewState(activeSqlTab.id, state)}
                canNavigateObject={canNavigateObject}
                onOpenObject={openSqlObject}
                onRun={() => { void runs.execute(activeSqlTab.id, 'current') }} />
            ) : editorChunk.error !== undefined ? (
              <div className="dc-panel" style={{ padding: 16, gap: 8 }} role="alert" data-dc-editor-error="">
                <div className="dc-error">{t('SQL 编辑器加载失败：{message}', { message: editorChunk.error })}</div>
                <div><button type="button" className="dc-btn" onClick={editorChunk.retry}>{t('重试')}</button></div>
              </div>
            ) : <div className="dc-muted" style={{ padding: 16 }} role="status" data-dc-editor-loading="">{t('正在加载 SQL 编辑器…')}</div>
          ) : null}
        </div>
      )}
      {closing !== undefined && (
        <Modal title={t('关闭含未提交事务的标签')} onClose={() => { if (!closingBusy) setClosing(undefined) }}>
          <div style={{ lineHeight: 1.6 }}>{t('标签「{title}」还有一个未提交的事务。关闭前请选择：', { title: closing.title })}</div>
          <div className="dc-muted">{t('提交会永久写入数据库；回滚会撤销这个标签在本事务中的全部更改。提交或回滚失败时标签保持打开。')}</div>
          {closingError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 0' }}>{errorText(closingError)}</div>}
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 10 }}>
            <button type="button" className="dc-btn" disabled={closingBusy} onClick={() => setClosing(undefined)} data-dc-close-tx-cancel="">{t('取消')}</button>
            <button type="button" className="dc-btn dc-btn-danger" disabled={closingBusy} onClick={() => void closeWithTransaction('rollback')} data-dc-close-tx-rollback="">{t('回滚并关闭')}</button>
            <button type="button" className="dc-btn dc-btn-primary" disabled={closingBusy} onClick={() => void closeWithTransaction('commit')} data-dc-close-tx-commit="">{t('提交并关闭')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}
