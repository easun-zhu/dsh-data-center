/** Export tasks & artifacts: v2's TaskCenter surface, presented inside the restored results area. */
import { useState, type ReactNode } from 'react'
import type { TaskStatusView } from '../../shared/types.ts'
import { toUiError } from '../api.ts'
import { taskIdOf } from '../ids.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { formatBytes, formatClock, formatDuration, shortId } from './helpers.ts'
import { errorText } from './ui.tsx'

export function TasksPanel({ onClose }: { readonly onClose: () => void }): ReactNode {
  const { api, stores } = useWorkbench()
  const { tasks, ui } = stores
  const taskList = useStoreSelector(tasks.store, (state) => state.tasks)
  const tasksError = useStoreSelector(tasks.store, (state) => state.error)
  const [logs, setLogs] = useState<Readonly<Record<string, TaskStatusView>>>({})
  const [logBusy, setLogBusy] = useState<string>()
  const [logErrors, setLogErrors] = useState<Readonly<Record<string, string>>>({})
  const loadLog = async (taskId: string): Promise<void> => {
    setLogBusy(taskId)
    setLogErrors((current) => { const next = { ...current }; delete next[taskId]; return next })
    try {
      const status = await api.getTask({ taskId: taskIdOf(taskId) })
      setLogs((current) => ({ ...current, [taskId]: status }))
    } catch (cause) { setLogErrors((current) => ({ ...current, [taskId]: errorText(toUiError(cause)) })) } finally { setLogBusy(undefined) }
  }
  const toggleLog = (taskId: string): void => {
    if (logs[taskId] !== undefined) { setLogs((current) => { const next = { ...current }; delete next[taskId]; return next }) }
    else void loadLog(taskId)
  }
  const eventText = (event: TaskStatusView['events'][number]): string => {
    const time = formatClock(event.at)
    switch (event.type) {
      case 'task/state': return `${time}  状态 ${stateLabel(event.state)} · ${event.message} · ${Math.round(event.progress * 100)}%`
      case 'task/log': return `${time}  [${event.level}] ${event.text}${event.lossy === true ? '（早期日志已省略）' : ''}`
      case 'task/artifact': return `${time}  产物 ${event.artifact.filename} · ${formatBytes(event.artifact.bytes)} · ${event.artifact.mime}`
      case 'task/terminal': return `${time}  结束 ${stateLabel(event.state)}${event.error === undefined ? '' : ` · [${event.error.code}] ${event.error.message}`} · ${event.artifacts.length} 个产物`
    }
  }
  const badge = (state: string): string => state === 'succeeded' ? 'dc-ok' : ['failed', 'cancelled', 'interrupted'].includes(state) ? 'dc-error' : 'dc-warn'
  const stateLabel = (state: string): string => ({ queued: '排队中', running: '运行中', stopping: '停止中', succeeded: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }[state] ?? state)
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-tasks="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <strong>导出任务与产物</strong>
        <span className="dc-muted">任务由 Host 拥有，关闭页面不会取消；成功后产物可再次下载。</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void tasks.reload().then(() => ui.notify('任务列表已刷新。'))}>刷新</button>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={onClose} aria-label="关闭任务">×</button>
      </div>
      {tasksError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }} data-dc-tasks-error="">{errorText(tasksError)}</div>}
      <div style={{ overflow: 'auto', flex: 1, minHeight: 0, padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {taskList.length === 0 && <div className="dc-muted">还没有任务。执行一条 SQL 后，在结果上方的「导出」菜单里创建 CSV / JSONL 导出任务。</div>}
        {taskList.map((task) => (
          <div key={task.id} style={{ borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', paddingBottom: 8 }} data-dc-task={task.id} data-dc-task-state={task.state}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong>{task.title}</strong><span className={badge(task.state)}>{stateLabel(task.state)}</span>
              <span className="dc-muted">{task.message} · {Math.round(task.progress * 100)}% · 行 {task.counters.rows ?? 0} · {formatBytes(task.counters.bytes)}</span>
              <span style={{ flex: 1 }} />
              {['queued', 'running', 'stopping'].includes(task.state) && <button type="button" className="dc-btn dc-btn-danger" disabled={task.state === 'stopping'} onClick={() => void tasks.cancelTask(task.id)} data-dc-task-cancel="">取消任务</button>}
            </div>
            <div style={{ height: 4, background: 'var(--dsw-alias-bg-layer-1)', borderRadius: 2, margin: '4px 0', overflow: 'hidden' }}><div style={{ width: `${Math.round(Math.max(0, Math.min(1, task.progress)) * 100)}%`, height: '100%', background: 'var(--dsw-alias-state-business-primary)' }} /></div>
            {task.error !== undefined && <div className="dc-error" role="alert">[{task.error.code}] {task.error.message}{task.error.driverCode === undefined ? '' : ` (${task.error.driverCode})`}</div>}
            <div className="dc-muted">id {task.id} · 创建 {formatClock(task.createdAt)} · 目标 {task.scope.connectionId} / {task.scope.namespace.join('.') || 'default'} · {formatClock(task.finishedAt ?? task.startedAt ?? task.createdAt)}{task.finishedAt === undefined ? '' : ` · 耗时 ${formatDuration(task.finishedAt - task.createdAt)}`}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
              <button type="button" className="dc-btn dc-btn-ghost" onClick={() => toggleLog(task.id)} disabled={logBusy === task.id} data-dc-task-log-toggle="">{logs[task.id] === undefined ? '查看日志' : '收起日志'}</button>
              {logs[task.id] !== undefined && <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void loadLog(task.id)} disabled={logBusy === task.id}>刷新日志</button>}
              {logBusy === task.id && <span className="dc-muted">正在读取任务日志…</span>}
              {logErrors[task.id] !== undefined && <span className="dc-error" role="alert">{logErrors[task.id]}</span>}
            </div>
            {logs[task.id] !== undefined && (
              <div className="dc-box dc-mono" style={{ marginTop: 4, padding: '4px 8px', maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 'calc(var(--dsh-terminal-font-size, 13px) - 2px)' }} data-dc-task-log="" data-dc-task-log-events={logs[task.id]!.events.length}>
                {logs[task.id]!.events.length === 0 ? '任务尚无事件。' : logs[task.id]!.events.map((event) => <div key={event.seq} data-dc-task-log-event={event.type}>{eventText(event)}</div>)}
                {logs[task.id]!.resyncRequired === true && <div className="dc-warn">部分早期事件已从 Host 环形缓冲中淘汰；这里只能显示保留下来的日志。</div>}
              </div>
            )}
            {task.artifacts.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 }}>{task.artifacts.map((artifact) => (
              <div key={artifact.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="dc-pill">产物</span><span className="dc-mono">{artifact.filename}</span><span className="dc-muted">{formatBytes(artifact.bytes)} · {artifact.mime} · 过期 {formatClock(artifact.expiresAt)} · {shortId(artifact.id)}</span>
                <button type="button" className="dc-btn dc-btn-primary" onClick={() => void tasks.downloadArtifact(artifact)} data-dc-artifact-download="">下载</button>
                <button type="button" className="dc-btn dc-btn-danger" onClick={() => void tasks.deleteArtifact(artifact)} data-dc-artifact-delete="">删除产物</button>
              </div>
            ))}</div>}
          </div>
        ))}
      </div>
    </div>
  )
}
