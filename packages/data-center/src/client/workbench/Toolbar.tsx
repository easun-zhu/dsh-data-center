/**
 * The old two-row toolbar: target/run/link on row one; statement tools and the tab transaction on
 * row two. Execute / explain are gated by `executeDisabledReason` (dead target, running tab, missing
 * capability) and transaction buttons by `transaction.managed`; the connection picker only decides
 * what NEW tabs inherit — an existing tab keeps its explicit target until the user rebinds it.
 */
import { useMemo, type ReactNode } from 'react'
import { toUiError } from '../api.ts'
import type { WorkbenchStores } from '../store/workbenchStores.ts'
import { useStoreSelector } from '../store/react.ts'
import { selectActiveDetail, selectActiveSqlTab } from '../store/editorStore.ts'
import { selectActiveForTab } from '../store/transactionStore.ts'
import { aiSessionLayoutKey } from '../store/preferencesStore.ts'
import { useWorkbench } from './bridge.ts'
import { useNamespaces, useTargetSnapshot } from './catalog-hooks.ts'
import { featureReason, isMemoryDatabase, isSupported, manifestFor, targetFromConnection, targetKey } from './helpers.ts'
import { executeDisabledReason, targetBinding, targetProblemText } from './target-binding.ts'
import { formatSqlText } from './sql.ts'
import { isRunLive } from './view-model.ts'
import { EnvTag, cx, errorText } from './ui.tsx'

const button = { flex: 'none', whiteSpace: 'nowrap' } as const
const picker = { flex: 'none' } as const
const EXECUTE_TITLE = '执行选中的 SQL；没有选中时执行光标所在的那条语句（Ctrl+Enter）'
const EXECUTE_ALL_TITLE = '执行编辑区里的全部语句，按分号逐条执行'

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
  const running = isRunLive(run)
  const txBusy = transaction?.busy === true

  const targetManifest = targetConnection === undefined ? undefined : manifestFor(drivers, targetConnection.driverId, targetConnection.productId)
  const defaultTarget = targetConnection === undefined ? undefined : targetFromConnection(targetConnection, drivers)
  const defaultNamespace = defaultTarget?.namespace?.[0] ?? ''
  const currentNamespace = target?.namespace?.[0] ?? ''
  const namespaceOptions = useMemo(() => [...new Set([defaultNamespace, currentNamespace, ...(namespaces.value ?? [])].filter((name) => name !== ''))], [defaultNamespace, currentNamespace, namespaces.value])

  const linkError = sessionError !== undefined ? errorText(sessionError) : session !== undefined && snapshotError !== undefined ? errorText(snapshotError) : null
  const targetProblem = session !== undefined && snapshotError !== undefined && (snapshotError.code.endsWith('target-stale') || snapshotError.code.endsWith('connection-not-found'))
  const needsRebind = sqlTab !== undefined && target !== undefined && workingConnection !== undefined
    && (targetConnection === undefined || targetConnection.id !== workingConnection.id || targetConnection.revision !== target.expectedRevision)
  const capsule = targetProblemText(binding)
  const showRebind = sqlTab !== undefined && target !== undefined && workingConnection !== undefined && (capsule !== undefined || needsRebind || targetProblem)
  const canBindUntargeted = sqlTab !== undefined && target === undefined && workingConnection !== undefined
  const queryBlocked = snapshot !== undefined && !isSupported(snapshot.capabilities, 'query.execute')
  const gate = { running, queryBlocked, queryReason: queryBlocked ? featureReason(snapshot?.capabilities.features['query.execute']) : undefined }
  const executeReason = executeDisabledReason(sqlTab, binding, gate)
  const explainReason = (analyze: boolean): string | undefined => executeDisabledReason(sqlTab, binding, gate, snapshot === undefined
    ? { supported: false, reason: '等待能力探测…' }
    : { supported: isSupported(snapshot.capabilities, analyze ? 'planner.analyze' : 'planner.estimated'), reason: featureReason(snapshot.capabilities.features[analyze ? 'planner.analyze' : 'planner.estimated']) })
  const estimateReason = explainReason(false)
  const analyzeReason = explainReason(true)
  // Transaction tools wait for the probe only when it already answered "unsupported"; an unprobed target stays usable.
  const txUnsupported = snapshot === undefined ? undefined : featureReason(snapshot.capabilities.features['transaction.managed'])
  const status = running ? '执行中' : activeConnection === undefined ? '未选择连接' : connectingNow ? '正在连接…' : linkError !== null ? linkError : targetProblem ? '目标已失效' : session === undefined ? '未连接' : loading || snapshot === undefined ? '正在读取能力…' : '就绪'
  const linkState = sessionError !== undefined ? 'error' : connectingNow ? 'connecting' : session !== undefined && snapshotError !== undefined ? 'error' : session !== undefined ? 'connected' : 'disconnected'
  const aiBound = aiSession !== undefined && aiSession !== ''
  const txSegment = transaction !== undefined
    ? `事务中 · ${transaction.target.namespace.join('.') || currentNamespace || '默认'} · ${transaction.statementCount} 条语句${transaction.busy ? ' · busy' : ''}`
    : manual ? '手动：下一次运行时开启事务' : null

  const pickConnection = (id: string): void => {
    // v2 target rule: this selector is the working connection for new tabs only. Existing tabs keep
    // their explicit targetRef until the user presses the explicit rebind button shown above.
    if (connectionList.some((item) => item.id === id)) editor.selectConnection(id)
  }
  const pickNamespace = (value: string): void => {
    if (sqlTab === undefined || target === undefined) return
    const namespace = value === '' ? [] : [value]
    editor.patchTarget(sqlTab.id, { ...target, ...(namespace.length === 0 ? { namespace: undefined } : { namespace }) })
    stores.ui.notify(`标签目标命名空间已设为 ${value === '' ? '默认' : value}。`)
  }
  const rebind = (): void => {
    if (sqlTab === undefined || workingConnection === undefined) return
    editor.bindTarget(sqlTab.id, workingConnection)
  }

  return (
    <div className="dc-toolbar" data-dc-toolbar="">
      <div className="dc-toolbar-row" data-dc-toolbar-row="target">
        <select className="dc-input" style={{ ...picker, width: 200 }} value={selectedConnectionId} data-dc-connection-pick="" aria-label="工具栏连接（新建标签继承）"
          onChange={(event) => pickConnection(event.target.value)} disabled={connectionList.length === 0}>
          {connectionList.length === 0 && <option value="">还没有连接</option>}
          {connectionList.length > 0 && selectedConnectionId === '' && <option value="">选择连接…</option>}
          {connectionList.map((item) => <option key={item.id} value={item.id}>{item.name}{item.environment === undefined || item.environment === '' ? '' : ` · ${item.environment}`}{item.readOnly ? ' · 只读' : ''}</option>)}
        </select>
        {workingConnection !== undefined && <EnvTag environment={workingConnection.environment} color={workingConnection.color} />}
        {workingConnection !== undefined && isMemoryDatabase(workingConnection.options) && (
          <span className="dc-warn" title="内存数据库：会话关闭、连接断开或插件卸载后数据会丢失" data-dc-memory-hint="">内存库：断开后数据丢失</span>
        )}
        {capsule !== undefined && target !== undefined && (
          <span className="dc-pill" data-dc-tab-target="" data-dc-tab-target-problem={binding.kind} title="这个 SQL 标签的目标已失效或已变更；连接选择器只影响新建标签，不会悄悄改写它。" style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>{capsule} · {targetConnection?.name ?? target.connectionId} · rev {target.expectedRevision ?? '?'}</span>
        )}
        {canBindUntargeted && workingConnection !== undefined && (
          <button type="button" className="dc-btn dc-btn-primary" style={button} onClick={rebind} title="这个标签还没有目标。把它绑定到当前连接选择器里的连接版本。" data-dc-bind="">绑定到当前连接</button>
        )}
        {showRebind && workingConnection !== undefined && (
          <>
            {capsule === undefined && target !== undefined && (
              <span className="dc-pill" data-dc-tab-target="" title="连接选择器只影响新建标签；这个 SQL 标签的运行目标由显式 targetRef 固定，不会悄悄漂移。" style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>标签仍绑定：{targetConnection?.name ?? target.connectionId} · rev {target.expectedRevision ?? '?'}</span>
            )}
            <button type="button" className="dc-btn" style={button} onClick={rebind} title="把这个 SQL 标签的 targetRef 改为当前连接选择器中的连接版本" data-dc-rebind="">重绑到当前连接</button>
          </>
        )}
        <select className="dc-input" style={{ ...picker, width: 180 }}
          value={currentNamespace || defaultNamespace} onChange={(event) => pickNamespace(event.target.value === defaultNamespace ? '' : event.target.value)} disabled={sqlTab === undefined || target === undefined}
          title={targetManifest?.namespaces.map((level) => level.key).join(' / ') || '命名空间'} data-dc-database="" aria-label="标签命名空间">
          {namespaceOptions.length === 0 && <option value="">{sqlTab === undefined ? '无活动 SQL 标签' : '默认命名空间'}</option>}
          {namespaceOptions.map((name) => <option key={name} value={name}>{name}{name === defaultNamespace ? '（连接默认）' : ''}</option>)}
        </select>
        <span className="dc-divider" aria-hidden="true" />
        <button type="button" className="dc-btn dc-btn-primary" style={button} onClick={() => { if (tabId !== undefined) void runs.execute(tabId, 'current') }} disabled={executeReason !== undefined} title={executeReason ?? EXECUTE_TITLE} data-dc-run="">▶ 执行当前</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) void runs.execute(tabId, 'all') }} disabled={executeReason !== undefined} title={executeReason ?? EXECUTE_ALL_TITLE} data-dc-run-all="">▶ 执行全部</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) void runs.cancel(tabId) }} disabled={!running} data-dc-stop="">■ 停止</button>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 'inherit', fontWeight: 'inherit', color: 'inherit', whiteSpace: 'nowrap', flex: 'none' }}
          title="默认遇到第一条失败语句即停止；勾选后记录失败并继续执行剩余语句（stopOnError=false）。" data-dc-continue-on-error="">
          <input type="checkbox" checked={!stopOnError} onChange={(event) => runs.setStopOnError(!event.target.checked)} aria-label="遇错继续"
            title="遇错继续：单条语句失败后仍执行剩余语句（默认关闭，遇错即停止）" data-dc-continue-on-error-checkbox="" />
          <span>遇错继续</span>
        </label>
        <span className={cx(linkError !== null ? 'dc-error' : 'dc-muted')} style={{ marginLeft: 'auto', maxWidth: '32%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} data-dc-run-state="" data-dc-link-state={linkState} title={linkError ?? undefined}>{status}</span>
      </div>
      <div className="dc-toolbar-row" data-dc-toolbar-row="tools">
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) void runs.explain(tabId, false) }} disabled={estimateReason !== undefined} title={estimateReason ?? '显示光标所在语句（有选中则用选区）的估计执行计划'} data-dc-explain="">执行计划</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) void runs.explain(tabId, true) }} disabled={analyzeReason !== undefined} title={analyzeReason ?? '实际执行光标所在的普通读并显示真实计划（只接受读）'} data-dc-analyze="">实际执行计划</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) formatTab(stores, tabId) }} disabled={sqlTab === undefined || sqlTab.text.trim() === ''} title="格式化选中的 SQL，没有选中就格式化整个标签" data-dc-format="">格式化</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (tabId !== undefined) ai.sendToAi(tabId) }} disabled={!aiBound || sqlTab === undefined || sqlTab.text.trim() === ''} title={aiBound ? '把光标所在的 SQL（有选中则用选区）作为引用放进这个连接绑定的对话草稿，不自动发送' : '这个连接还没有绑定的对话：先在右侧 AI 面板新建一个对话'} data-dc-send-ai="">⤴ 发给 AI</button>
        {sqlTab !== undefined && (
          <>
            <span className="dc-divider" aria-hidden="true" />
            <button type="button" className="dc-btn" style={button} onClick={() => transactions.toggleManual(tabId!)} disabled={txBusy || txUnsupported !== undefined} title={txUnsupported ?? '切换这个 SQL 标签的提交模式。自动提交：每次运行结束即释放。手动：下一次运行开启事务，提交 / 回滚结束。'} aria-pressed={manual} data-dc-auto-commit={manual ? 'manual' : 'auto'}>{manual ? '手动提交' : '自动提交'}</button>
            <button type="button" className="dc-btn" style={button} onClick={() => { void transactions.commit(tabId!) }} disabled={transaction === undefined || txBusy} title="提交这个标签的事务并释放连接" data-dc-tx-commit="">提交</button>
            <button type="button" className="dc-btn" style={button} onClick={() => { void transactions.rollback(tabId!) }} disabled={transaction === undefined || txBusy} title="回滚这个标签的事务" data-dc-tx-rollback="">回滚</button>
          </>
        )}
        {txSegment !== null && <span className={cx(transaction === undefined && 'dc-muted')} style={{ marginLeft: 'auto', ...(transaction !== undefined ? { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } : {}) }} data-dc-tx-state={transaction === undefined ? 'none' : 'active'} data-dc-tx-statements={transaction?.statementCount ?? 0}>{txSegment}</span>}
      </div>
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
  } catch (cause) { stores.runs.setTabError(tabId, { code: 'database/split-error', message: `格式化失败：${toUiError(cause).message}` }) }
}
