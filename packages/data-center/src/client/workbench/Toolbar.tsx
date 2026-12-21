/** The old two-row toolbar: target/run/link on row one; statement tools and the tab transaction on row two. */
import { useEffect, useState, type ReactNode } from 'react'
import { useWorkbench } from './bridge.ts'
import { featureReason, formatDuration, isSupported, manifestFor, targetFromConnection, targetKey } from './helpers.ts'
import { EnvTag, cx, errorText } from './ui.tsx'

const button = { flex: 'none', whiteSpace: 'nowrap' } as const
const picker = { flex: 'none' } as const

export function Toolbar(): ReactNode {
  const workbench = useWorkbench()
  const {
    api, drivers, connections, selectedConnectionId, selectConnection, bindTab, activeSqlTab, activeDetail, updateTab, execute, cancel,
    explain, format, sendToAi, toggleManual, commit, rollback, connectionSessions, connectionConnecting, connectionErrors,
    snapshots, snapshotErrors, snapshotLoading, runs, manualTabs, transactions, layout, notify,
  } = workbench
  const sqlTab = activeDetail === undefined ? activeSqlTab : undefined
  const target = sqlTab?.targetRef
  const workingConnection = connections.find((item) => item.id === selectedConnectionId) ?? connections[0]
  const targetConnection = target === undefined ? undefined : connections.find((item) => item.id === target.connectionId)
  const activeConnection = sqlTab === undefined ? workingConnection : targetConnection
  const key = target === undefined ? '' : targetKey(target)
  const snapshot = key === '' ? undefined : snapshots[key]
  const snapshotError = key === '' ? undefined : snapshotErrors[key]
  const loading = key !== '' && snapshotLoading[key] === true
  const session = activeConnection === undefined ? undefined : connectionSessions[activeConnection.id]
  const connecting = activeConnection !== undefined && session === undefined && connectionConnecting[activeConnection.id] === true
  const sessionError = activeConnection === undefined ? undefined : connectionErrors[activeConnection.id]
  const activeRun = sqlTab === undefined ? undefined : runs[sqlTab.id]
  const running = activeRun !== undefined && ['queued', 'running', 'stopping'].includes(activeRun.state)
  const tx = sqlTab === undefined ? undefined : transactions.find((candidate) => candidate.owner.kind === 'tab' && candidate.owner.id === sqlTab.id && candidate.state === 'active')
  const manual = sqlTab !== undefined && manualTabs[sqlTab.id] === true
  const txBusy = tx?.busy === true
  const [namespaces, setNamespaces] = useState<readonly string[]>([])

  useEffect(() => {
    let cancelled = false
    setNamespaces([])
    if (target === undefined || snapshot === undefined || !isSupported(snapshot.capabilities, 'catalog.browse')) return
    void api.listNamespaces({ target }).then((result) => { if (!cancelled) setNamespaces(result.items) }).catch(() => { if (!cancelled) setNamespaces([]) })
    return () => { cancelled = true }
  }, [key, snapshot === undefined])

  const targetManifest = targetConnection === undefined ? undefined : manifestFor(drivers, targetConnection.driverId, targetConnection.productId)
  const defaultTarget = targetConnection === undefined ? undefined : targetFromConnection(targetConnection, drivers)
  const defaultNamespace = defaultTarget?.namespace?.[0] ?? ''
  const currentNamespace = target?.namespace?.[0] ?? ''
  const namespaceOptions = [...new Set([defaultNamespace, currentNamespace, ...namespaces].filter((name) => name !== ''))]
  const linkError = sessionError !== undefined ? errorText(sessionError) : session !== undefined && snapshotError !== undefined ? errorText(snapshotError) : null
  const targetProblem = session !== undefined && snapshotError !== undefined && (snapshotError.code.endsWith('target-stale') || snapshotError.code.endsWith('connection-not-found'))
  const needsRebind = sqlTab !== undefined && target !== undefined && workingConnection !== undefined
    && (targetConnection === undefined || targetConnection.id !== workingConnection.id || targetConnection.revision !== target.expectedRevision)
  const showRebind = sqlTab !== undefined && target !== undefined && workingConnection !== undefined && (needsRebind || targetProblem)
  const canBindUntargeted = sqlTab !== undefined && target === undefined && workingConnection !== undefined
  const canExplain = sqlTab !== undefined && target !== undefined && sqlTab.text.trim() !== '' && isSupported(snapshot?.capabilities, 'planner.estimated') && !targetProblem
  const canAnalyze = sqlTab !== undefined && target !== undefined && sqlTab.text.trim() !== '' && isSupported(snapshot?.capabilities, 'planner.analyze') && !targetProblem
  const queryBlocked = snapshot !== undefined && !isSupported(snapshot.capabilities, 'query.execute')
  const queryReason = queryBlocked ? featureReason(snapshot?.capabilities.features['query.execute']) : undefined
  const status = running ? '执行中' : activeConnection === undefined ? '未选择连接' : connecting ? '正在连接…' : linkError !== null ? linkError : targetProblem ? '目标已失效' : session === undefined ? '未连接' : loading || snapshot === undefined ? '正在读取能力…' : '就绪'
  const linkState = sessionError !== undefined ? 'error' : connecting ? 'connecting' : session !== undefined && snapshotError !== undefined ? 'error' : session !== undefined ? 'connected' : 'disconnected'

  const pickConnection = (id: string): void => {
    const next = connections.find((candidate) => candidate.id === id)
    // v2 target rule: this selector is the working connection for new tabs only. Existing tabs keep
    // their explicit targetRef until the user presses the explicit rebind button shown above.
    if (next !== undefined) selectConnection(next.id)
  }
  const pickNamespace = (value: string): void => {
    if (sqlTab === undefined || target === undefined) return
    const namespace = value === '' ? [] : [value]
    updateTab(sqlTab.id, { targetRef: { ...target, ...(namespace.length === 0 ? { namespace: undefined } : { namespace }) } })
    notify(`标签目标命名空间已设为 ${value === '' ? '默认' : value}。`)
  }
  const onToggleManual = (): void => { if (sqlTab !== undefined) void toggleManual(sqlTab.id) }
  const aiBound = sqlTab?.targetRef !== undefined && (layout[`ai.session.${sqlTab.targetRef.connectionId}`] ?? '') !== ''
  const txSegment = tx !== undefined
    ? `事务中 · ${tx.target.namespace.join('.') || currentNamespace || '默认'} · ${tx.statementCount} 条语句${tx.busy ? ' · busy' : ''}`
    : manual ? '手动：下一次运行时开启事务' : null

  return (
    <div className="dc-toolbar" data-dc-toolbar="">
      <div className="dc-toolbar-row" data-dc-toolbar-row="target">
        <select className="dc-input" style={{ ...picker, width: 200 }} value={selectedConnectionId || ''} data-dc-connection-pick="" aria-label="工具栏连接（新建标签继承）"
          onChange={(event) => pickConnection(event.target.value)} disabled={connections.length === 0}>
          {connections.length === 0 && <option value="">还没有连接</option>}
          {connections.length > 0 && !connections.some((item) => item.id === selectedConnectionId) && <option value="">选择连接…</option>}
          {connections.map((item) => <option key={item.id} value={item.id}>{item.name}{item.environment === undefined || item.environment === '' ? '' : ` · ${item.environment}`}{item.readOnly ? ' · 只读' : ''}</option>)}
        </select>
        {workingConnection !== undefined && <EnvTag environment={workingConnection.environment} color={workingConnection.color} />}
        {canBindUntargeted && sqlTab !== undefined && workingConnection !== undefined && (
          <button type="button" className="dc-btn dc-btn-primary" style={button} onClick={() => bindTab(sqlTab.id, workingConnection)} title="这个标签还没有目标。把它绑定到当前连接选择器里的连接版本。" data-dc-bind="">绑定到当前连接</button>
        )}
        {showRebind && sqlTab !== undefined && workingConnection !== undefined && (
          <>
            <span className="dc-pill" data-dc-tab-target="" title="连接选择器只影响新建标签；这个 SQL 标签的运行目标由显式 targetRef 固定，不会悄悄漂移。" style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>标签仍绑定：{targetConnection?.name ?? target.connectionId} · rev {target?.expectedRevision ?? '?'}</span>
            <button type="button" className="dc-btn" style={button} onClick={() => { bindTab(sqlTab.id, workingConnection); notify(`已显式重绑到「${workingConnection.name}」rev ${workingConnection.revision}。`) }} title="把这个 SQL 标签的 targetRef 改为当前连接选择器中的连接版本" data-dc-rebind="">重绑到当前连接</button>
          </>
        )}
        <select className="dc-input" style={{ ...picker, width: 180 }}
          value={currentNamespace || defaultNamespace} onChange={(event) => pickNamespace(event.target.value === defaultNamespace ? '' : event.target.value)} disabled={sqlTab === undefined || target === undefined}
          title={targetManifest?.namespaces.map((level) => level.key).join(' / ') || '命名空间'} data-dc-database="" aria-label="标签命名空间">
          {namespaceOptions.length === 0 && <option value="">{sqlTab === undefined ? '无活动 SQL 标签' : '默认命名空间'}</option>}
          {namespaceOptions.map((name) => <option key={name} value={name}>{name}{name === defaultNamespace ? '（连接默认）' : ''}</option>)}
        </select>
        <span className="dc-divider" aria-hidden="true" />
        <button type="button" className="dc-btn dc-btn-primary" style={button} onClick={() => { if (sqlTab !== undefined) void execute(sqlTab.id, 'current') }} disabled={running || sqlTab === undefined || target === undefined || queryBlocked || targetProblem} title={queryReason ?? (targetProblem ? '标签目标已失效，请先显式重绑到当前连接版本。' : '执行选中的 SQL；没有选中时执行光标所在的那条语句（Ctrl+Enter）')} data-dc-run="">▶ 执行当前</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (sqlTab !== undefined) void execute(sqlTab.id, 'all') }} disabled={running || sqlTab === undefined || target === undefined || queryBlocked || targetProblem} title={queryReason ?? (targetProblem ? '标签目标已失效，请先显式重绑到当前连接版本。' : '执行编辑区里的全部语句，按分号逐条执行')} data-dc-run-all="">▶ 执行全部</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (sqlTab !== undefined) void cancel(sqlTab.id) }} disabled={!running} data-dc-stop="">■ 停止</button>
        <span className={cx(linkError !== null ? 'dc-error' : 'dc-muted')} style={{ marginLeft: 'auto', maxWidth: '32%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} data-dc-run-state="" data-dc-link-state={linkState} title={linkError ?? undefined}>{status}</span>
      </div>
      <div className="dc-toolbar-row" data-dc-toolbar-row="tools">
        <button type="button" className="dc-btn" style={button} onClick={() => { if (sqlTab !== undefined) void explain(sqlTab.id, false) }} disabled={running || !canExplain} title={snapshot === undefined ? '等待能力探测…' : canExplain ? '显示光标所在语句（有选中则用选区）的估计执行计划' : featureReason(snapshot.capabilities.features['planner.estimated']) ?? '执行计划不可用'} data-dc-explain="">执行计划</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (sqlTab !== undefined) void explain(sqlTab.id, true) }} disabled={running || !canAnalyze} title={snapshot === undefined ? '等待能力探测…' : canAnalyze ? '实际执行光标所在的普通读并显示真实计划（只接受读）' : featureReason(snapshot.capabilities.features['planner.analyze']) ?? '实际执行计划不可用'} data-dc-analyze="">实际执行计划</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (sqlTab !== undefined) format(sqlTab.id) }} disabled={sqlTab === undefined || sqlTab.text.trim() === ''} title="格式化选中的 SQL，没有选中就格式化整个标签" data-dc-format="">格式化</button>
        <button type="button" className="dc-btn" style={button} onClick={() => { if (sqlTab !== undefined) sendToAi(sqlTab.id) }} disabled={!aiBound || sqlTab === undefined || sqlTab.text.trim() === ''} title={aiBound ? '把光标所在的 SQL（有选中则用选区）作为引用放进这个连接绑定的对话草稿，不自动发送' : '这个连接还没有绑定的对话：先在右侧 AI 面板新建一个对话'} data-dc-send-ai="">⤴ 发给 AI</button>
        {sqlTab !== undefined && (
          <>
            <span className="dc-divider" aria-hidden="true" />
            <button type="button" className="dc-btn" style={button} onClick={onToggleManual} disabled={txBusy} title="切换这个 SQL 标签的提交模式。自动提交：每次运行结束即释放。手动：下一次运行开启事务，提交 / 回滚结束。" aria-pressed={manual} data-dc-auto-commit={manual ? 'manual' : 'auto'}>{manual ? '手动提交' : '自动提交'}</button>
            <button type="button" className="dc-btn" style={button} onClick={() => { if (sqlTab !== undefined) void commit(sqlTab.id) }} disabled={tx === undefined || txBusy} title="提交这个标签的事务并释放连接" data-dc-tx-commit="">提交</button>
            <button type="button" className="dc-btn" style={button} onClick={() => { if (sqlTab !== undefined) void rollback(sqlTab.id) }} disabled={tx === undefined || txBusy} title="回滚这个标签的事务" data-dc-tx-rollback="">回滚</button>
          </>
        )}
        {txSegment !== null && <span className={cx(tx === undefined && 'dc-muted')} style={{ marginLeft: 'auto', ...(tx !== undefined ? { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } : {}) }} data-dc-tx-state={tx === undefined ? 'none' : 'active'} data-dc-tx-statements={tx?.statementCount ?? 0}>{txSegment}</span>}
      </div>
    </div>
  )
}
