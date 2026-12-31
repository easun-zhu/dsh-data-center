/**
 * The old two-row toolbar: target/run/link on row one; statement tools and the tab transaction on
 * row two. Execute / explain are gated by `executeDisabledReason` (dead target, running tab, missing
 * capability) and transaction buttons by `transaction.managed`. With an active SQL tab the
 * connection picker is an explicit rebind control: choosing another connection rewrites that
 * tab's target and keeps the toolbar/AI selection in step. Without one it falls back to the
 * sidebar behaviour (activate that connection's SQL tab, or only make it current for new tabs).
 */
import { useMemo, type ReactNode } from 'react'
import { toUiError } from '../api.ts'
import { t } from '../i18n.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import type { WorkbenchStores } from '../store/workbenchStores.ts'
import { useStoreSelector } from '../store/react.ts'
import { selectActiveDetail, selectActiveSqlTab } from '../store/editorStore.ts'
import { isolationLabel, selectActiveForTab } from '../store/transactionStore.ts'
import { aiSessionLayoutKey } from '../store/preferencesStore.ts'
import { useWorkbench } from './bridge.ts'
import { useNamespaces, useTargetSnapshot } from './catalog-hooks.ts'
import { featureReason, isMemoryDatabase, isSupported, manifestFor, missingRequiredNamespace, targetFromConnection, targetKey } from './helpers.ts'
import { executeDisabledReason, planGate, targetBinding, targetProblemText } from './target-binding.ts'
import { formatSqlText } from './sql.ts'
import { isRunLive } from './view-model.ts'
import { EnvTag, cx, errorText } from './ui.tsx'
import { TransactionBar } from './TransactionBar.tsx'
import { LiveDuration } from './live-duration.tsx'

const button = { flex: 'none', whiteSpace: 'nowrap' } as const
const picker = { flex: 'none' } as const

export function Toolbar(): ReactNode {
  const { stores, ai } = useWorkbench()
  const { connections, editor, runs, transactions, preferences, catalog } = stores
  const drivers = useStoreSelector(connections.store, (state) => state.drivers)
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const sessions = useStoreSelector(connections.store, (state) => state.sessions)
  const connecting = useStoreSelector(connections.store, (state) => state.connecting)
  const connectionErrors = useStoreSelector(connections.store, (state) => state.errors)
  const selectedConnectionId = useStoreSelector(editor.store, (state) => state.selectedConnectionId)
  const sqlTab = useStoreSelector(editor.store, (state) => (selectActiveDetail(state) === undefined ? selectActiveSqlTab(state) : undefined))
  const tabId = sqlTab?.id
  const run = useStoreSelector(runs.store, (state) => (tabId === undefined ? undefined : state.runs[tabId]))
  const busy = useStoreSelector(runs.store, (state) => tabId !== undefined && state.busy[tabId] === true)
  const busyStartedAt = useStoreSelector(runs.store, (state) => (tabId === undefined ? undefined : state.busySince[tabId]))
  const stopOnError = useStoreSelector(runs.store, (state) => state.stopOnError)
  const transaction = useStoreSelector(transactions.store, (state) => selectActiveForTab(state.transactions, tabId))
  const manual = useStoreSelector(transactions.store, (state) => tabId !== undefined && state.manualTabs[tabId] === true)
  const aiSession = useStoreSelector(preferences.store, (state) => (sqlTab?.targetRef === undefined ? undefined : state.layout[aiSessionLayoutKey(sqlTab.targetRef.connectionId)]))
  const target = sqlTab?.targetRef
  const key = target === undefined ? '' : targetKey(target)
  const snapshot = useTargetSnapshot(target)
  const snapshotError = useStoreSelector(catalog.store, (state) => (target === undefined ? undefined : state.snapshotErrors[key]))
  const loading = useStoreSelector(catalog.store, (state) => (target === undefined ? false : state.snapshotLoading[key] === true))
  const namespaces = useNamespaces(target)

  const workingConnection = connectionList.find((item) => item.id === selectedConnectionId)
  const targetConnection = target === undefined ? undefined : connectionList.find((item) => item.id === target.connectionId)
  const activeConnection = sqlTab === undefined ? workingConnection : targetConnection
  const binding = targetBinding(target, connectionList)
  const session = activeConnection === undefined ? undefined : sessions[activeConnection.id]
  const connectingNow = activeConnection !== undefined && session === undefined && connecting[activeConnection.id] === true
  const sessionError = activeConnection === undefined ? undefined : connectionErrors[activeConnection.id]
  const live = isRunLive(run)
  const running = live || busy
  const txBusy = transaction?.busy === true

  const targetManifest = targetConnection === undefined ? undefined : manifestFor(drivers, targetConnection.driverId, targetConnection.productId)
  const defaultTarget = targetConnection === undefined ? undefined : targetFromConnection(targetConnection, drivers)
  const defaultNamespace = defaultTarget?.namespace?.[0] ?? ''
  const currentNamespace = target?.namespace?.[0] ?? ''
  const namespaceOptions = useMemo(() => [...new Set([defaultNamespace, currentNamespace, ...(namespaces.value ?? [])].filter((name) => name !== ''))], [defaultNamespace, currentNamespace, namespaces.value])
  const namespaceValue = currentNamespace || defaultNamespace
  const namespaceMissing = missingRequiredNamespace(target, targetConnection, targetManifest)

  const linkError = sessionError !== undefined ? errorText(sessionError) : session !== undefined && snapshotError !== undefined ? errorText(snapshotError) : null
  const targetProblem = session !== undefined && snapshotError !== undefined && (snapshotError.code.endsWith('target-stale') || snapshotError.code.endsWith('connection-not-found'))
  const needsRebind = sqlTab !== undefined && target !== undefined && workingConnection !== undefined
    && (targetConnection === undefined || targetConnection.id !== workingConnection.id || targetConnection.revision !== target.expectedRevision)
  const capsule = targetProblemText(binding)
  const showRebind = sqlTab !== undefined && target !== undefined && workingConnection !== undefined && (capsule !== undefined || needsRebind || targetProblem)
  const canBindUntargeted = sqlTab !== undefined && target === undefined && workingConnection !== undefined
  const queryBlocked = snapshot !== undefined && !isSupported(snapshot.capabilities, FEATURE_SLICES.query.execute)
  const gate = { running, queryBlocked, queryReason: queryBlocked ? featureReason(snapshot?.capabilities.features[FEATURE_SLICES.query.execute]) : undefined, namespaceMissing }
  const executeReason = executeDisabledReason(sqlTab, binding, gate)
  // The single toolbar plan button opens the estimated plan by default; actual plans are requested
  // explicitly from the plan pane.
  const estimatedPlan = planGate(snapshot, sqlTab, binding, gate, false)
  // Transaction tools wait for the probe only when it already answered "unsupported"; an unprobed target stays usable.
  const txUnsupported = snapshot === undefined ? undefined : featureReason(snapshot.capabilities.features[FEATURE_SLICES.transaction.managed])
  const elapsedStartedAt = running ? run?.startedAt ?? busyStartedAt : undefined
  const status = running
    ? elapsedStartedAt === undefined ? t('执行中') : <span data-dc-run-elapsed="">{t('执行中')} · {t('耗时')} <LiveDuration startedAt={elapsedStartedAt} /></span>
    : activeConnection === undefined ? t('未选择连接') : connectingNow ? t('正在连接…') : linkError !== null ? linkError : targetProblem ? t('目标已失效') : session === undefined ? t('未连接') : loading || snapshot === undefined ? t('正在读取能力…') : namespaceMissing ? t('选择库…') : t('就绪')
  const linkState = sessionError !== undefined ? 'error' : connectingNow ? 'connecting' : session !== undefined && snapshotError !== undefined ? 'error' : session !== undefined ? 'connected' : 'disconnected'
  const aiBound = aiSession !== undefined && aiSession !== ''
  const txSegment = transaction !== undefined
    ? t('事务中 · {namespace} · {count} 条语句', { namespace: transaction.target.namespace.join('.') || currentNamespace || t('默认'), count: transaction.statementCount })
      + (transaction.isolation === undefined ? '' : ` · ${isolationLabel(transaction.isolation)}`) + (transaction.readOnly === true ? ` · ${t('只读')}` : '')
      + (transaction.savepoints.length === 0 ? '' : ` · ${t('保存点 {count}', { count: transaction.savepoints.length })}`) + (transaction.busy ? ' · busy' : '')
    : manual ? t('手动：下一次运行时开启事务') : null
  // A commit of an aborted block is really a rollback on the server; the user decides with that fact in hand.
  const commitOrConfirm = async (): Promise<void> => {
    if (tabId === undefined) return
    if (transaction?.aborted !== true) { void transactions.commit(tabId); return }
    const accepted = await stores.ui.confirm({
      title: t('事务已中止'), confirmLabel: t('仍要提交（服务器将回滚）'), cancelLabel: t('取消'), danger: true,
      lines: [t('本事务有语句失败，提交实际会回滚。'), t('服务器会以 ROLLBACK 结束这个事务；想保留之前成功的语句，请先回滚到保存点（如果建立过）。')],
    })
    if (accepted) void transactions.commit(tabId)
  }

  const pickConnection = (id: string): void => {
    const connection = connectionList.find((item) => item.id === id)
    if (connection === undefined) return
    // The SQL toolbar picker belongs to the active editor: choosing a connection there is the
    // user's explicit rebind action, so it updates this tab instead of jumping to another tab.
    if (sqlTab !== undefined) {
      editor.bindTarget(sqlTab.id, connection)
      return
    }
    editor.selectConnection(id)
  }
  const pickNamespace = (value: string): void => {
    if (sqlTab === undefined || target === undefined) return
    const namespace = value === '' ? [] : [value]
    editor.patchTarget(sqlTab.id, { ...target, ...(namespace.length === 0 ? { namespace: undefined } : { namespace }) })
    stores.ui.notify(t('标签目标命名空间已设为 {value}。', { value: value === '' ? t('默认') : value }))
  }
  const rebind = (): void => {
    if (sqlTab === undefined || workingConnection === undefined) return
    editor.bindTarget(sqlTab.id, workingConnection)
  }

  return (
    <div className="dc-toolbar" data-dc-toolbar="">
      <div className="dc-toolbar-row" data-dc-toolbar-row="target">
        <select className="dc-input" style={{ ...picker, width: 200 }} value={selectedConnectionId} data-dc-connection-pick="" aria-label={t('工具栏连接')}
          onChange={(event) => pickConnection(event.target.value)} disabled={connectionList.length === 0}>
          {connectionList.length === 0 && <option value="">{t('还没有连接')}</option>}
          {connectionList.length > 0 && selectedConnectionId === '' && <option value="">{t('选择连接…')}</option>}
          {connectionList.map((item) => <option key={item.id} value={item.id}>{item.name}{item.environment === undefined || item.environment === '' ? '' : ` · ${item.environment}`}{item.readOnly ? ` · ${t('只读')}` : ''}</option>)}
        </select>
        {workingConnection !== undefined && <EnvTag environment={workingConnection.environment} color={workingConnection.color} />}
        {workingConnection !== undefined && isMemoryDatabase(workingConnection.options) && (
          <span className="dc-warn" title={t('内存数据库：会话关闭、连接断开或插件卸载后数据会丢失')} data-dc-memory-hint="">{t('内存库：断开后数据丢失')}</span>
        )}
        {capsule !== undefined && target !== undefined && (
          <span className="dc-pill" data-dc-tab-target="" data-dc-tab-target-problem={binding.kind} title={t('这个 SQL 标签的目标已失效或已变更；请从连接下拉选择新连接，或按提示重绑。')} style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>{capsule} · {targetConnection?.name ?? target.connectionId} · rev {target.expectedRevision ?? '?'}</span>
        )}
        {canBindUntargeted && workingConnection !== undefined && (
          <button type="button" className="dc-btn dc-btn-primary" style={button} onClick={rebind} title={t('这个标签还没有目标。把它绑定到当前连接选择器里的连接版本。')} data-dc-bind="">{t('绑定到当前连接')}</button>
        )}
        {showRebind && workingConnection !== undefined && (
          <>
            {capsule === undefined && target !== undefined && (
              <span className="dc-pill" data-dc-tab-target="" title={t('从左侧切换连接不会改写当前 SQL 标签；在 SQL 编辑区的连接下拉里选择连接会自动重绑。')} style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>{t('标签仍绑定：{name} · rev {revision}', { name: targetConnection?.name ?? target.connectionId, revision: target.expectedRevision ?? '?' })}</span>
            )}
            <button type="button" className="dc-btn" style={button} onClick={rebind} title={t('把这个 SQL 标签的 targetRef 改为当前连接选择器中的连接版本')} data-dc-rebind="">{t('重绑到当前连接')}</button>
          </>
        )}
        <select className="dc-input" style={{ ...picker, width: 180, ...(namespaceMissing ? { borderColor: 'var(--dsw-alias-state-error-primary)' } : {}) }}
          value={namespaceValue} onChange={(event) => pickNamespace(event.target.value === defaultNamespace ? '' : event.target.value)} disabled={sqlTab === undefined || target === undefined}
          title={namespaceMissing ? t('请先选择数据库：当前连接没有配置默认数据库，请用工具栏的数据库下拉框选择一个库，或在连接配置里填写数据库。') : targetManifest?.namespaces.map((level) => level.key).join(' / ') || t('命名空间')}
          data-dc-database="" data-dc-database-missing={namespaceMissing ? '' : undefined} aria-invalid={namespaceMissing ? true : undefined} aria-label={t('标签命名空间')}>
          {namespaceValue === '' && <option value="">{sqlTab === undefined ? t('无活动 SQL 标签') : target === undefined ? t('默认命名空间') : namespaceMissing ? t('选择库…') : t('默认命名空间')}</option>}
          {namespaceOptions.map((name) => <option key={name} value={name}>{name}{name === defaultNamespace ? t('（连接默认）') : ''}</option>)}
        </select>
        <span className="dc-divider" aria-hidden="true" />
        <div className="dc-segment" role="group">
          <button type="button" className="dc-btn dc-btn-primary" style={button} onClick={() => { if (tabId !== undefined) void runs.execute(tabId, 'current') }} disabled={executeReason !== undefined} title={executeReason ?? t('执行选中的 SQL；没有选中时执行光标所在的那条语句（Ctrl+Enter）')} data-dc-run="">▶ {t('执行当前')}</button>
          <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) void runs.execute(tabId, 'all') }} disabled={executeReason !== undefined} title={executeReason ?? t('执行编辑区里的全部语句，按分号逐条执行')} data-dc-run-all="">▶ {t('执行全部')}</button>
          <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) void runs.cancel(tabId) }} disabled={!live} data-dc-stop="">■ {t('停止')}</button>
        </div>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 'inherit', fontWeight: 'inherit', color: 'inherit', whiteSpace: 'nowrap', flex: 'none' }}
          title={t('默认遇到第一条失败语句即停止；勾选后记录失败并继续执行剩余语句（stopOnError=false）。')} data-dc-continue-on-error="">
          <input type="checkbox" checked={!stopOnError} onChange={(event) => runs.setStopOnError(!event.target.checked)} aria-label={t('遇错继续')}
            title={t('遇错继续：单条语句失败后仍执行剩余语句（默认关闭，遇错即停止）')} data-dc-continue-on-error-checkbox="" />
          <span>{t('遇错继续')}</span>
        </label>
        <span className={cx(linkError !== null ? 'dc-error' : 'dc-muted')} style={{ marginLeft: 'auto', maxWidth: '32%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} data-dc-run-state="" data-dc-link-state={linkState} title={linkError ?? undefined}>{status}</span>
      </div>
      <div className="dc-toolbar-row" data-dc-toolbar-row="tools">
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) void runs.explain(tabId, false) }} disabled={estimatedPlan.disabled !== undefined} title={estimatedPlan.title} data-dc-explain="">{t('执行计划')}</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) formatTab(stores, tabId) }} disabled={sqlTab === undefined || sqlTab.text.trim() === ''} title={t('格式化选中的 SQL，没有选中就格式化整个标签')} data-dc-format="">{t('格式化')}</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) ai.sendToAi(tabId) }} disabled={!aiBound || sqlTab === undefined || sqlTab.text.trim() === ''} title={aiBound ? t('把光标所在的 SQL（有选中则用选区）作为引用放进这个连接绑定的对话草稿，不自动发送') : t('这个连接还没有绑定的对话：先在右侧 AI 面板新建一个对话')} data-dc-send-ai="">⤴ {t('发给 AI')}</button>
        {sqlTab !== undefined && (
          <>
            <span className="dc-divider" aria-hidden="true" />
            <div className="dc-segment" role="group">
              <button type="button" className="dc-btn" style={button} onClick={() => transactions.toggleManual(tabId!)} disabled={txBusy || txUnsupported !== undefined} title={txUnsupported ?? t('切换这个 SQL 标签的提交模式。自动提交：每次运行结束即释放。手动：下一次运行开启事务，提交 / 回滚结束。')} aria-pressed={manual} data-dc-auto-commit={manual ? 'manual' : 'auto'}>{manual ? t('手动提交') : t('自动提交')}</button>
              <button type="button" className="dc-btn" style={button} onClick={() => { void commitOrConfirm() }} disabled={transaction === undefined || txBusy}
                title={transaction?.aborted === true ? t('本事务有语句失败：提交实际会回滚（会先确认）') : t('提交这个标签的事务并释放连接')} data-dc-tx-commit="">{t('提交')}</button>
              <button type="button" className="dc-btn" style={button} onClick={() => { void transactions.rollback(tabId!) }} disabled={transaction === undefined || txBusy} title={t('回滚这个标签的事务')} data-dc-tx-rollback="">{t('回滚')}</button>
            </div>
          </>
        )}
        {txSegment !== null && <span className={cx(transaction === undefined && 'dc-muted', transaction?.aborted === true && 'dc-error')} style={{ marginLeft: 'auto', ...(transaction !== undefined && transaction.aborted !== true ? { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } : {}) }} data-dc-tx-state={transaction === undefined ? 'none' : 'active'} data-dc-tx-statements={transaction?.statementCount ?? 0} data-dc-tx-aborted={transaction?.aborted === true ? '' : undefined}>{txSegment}</span>}
        <span className="dc-muted" style={{ ...(txSegment === null ? { marginLeft: 'auto' } : {}), padding: '0 2px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} data-dc-execution-hint="">{t('Ctrl+Enter / Alt+Enter 执行当前语句')}</span>
      </div>
      {tabId !== undefined && <TransactionBar tabId={tabId} />}
    </div>
  )
}

/** Reformats the selection (or the whole tab) with the product's authoring profile; failures are reported on the tab. */
export function formatTab(stores: WorkbenchStores, tabId: string): void {
  const tab = stores.editor.tabOf(tabId)
  if (tab === undefined) return
  const connection = stores.connections.connectionOf(tab.targetRef?.connectionId ?? '')
  const profile = connection === undefined ? undefined : manifestFor(stores.connections.store.get().drivers, connection.driverId, connection.productId)?.authoring
  if (profile === undefined) return
  const selection = stores.editor.selectionOf(tabId)
  const from = selection.to > selection.from ? selection.from : 0
  const to = selection.to > selection.from ? selection.to : tab.text.length
  const text = tab.text.slice(from, to)
  try {
    const formatted = formatSqlText(text, profile, stores.preferences.store.get().prefs?.preferences.format)
    if (formatted !== '' && formatted !== text) stores.editor.setText(tabId, tab.text.slice(0, from) + formatted + tab.text.slice(to))
  } catch (cause) { stores.runs.setTabError(tabId, { code: 'database/split-error', message: t('格式化失败：{message}', { message: toUiError(cause).message }) }) }
}
