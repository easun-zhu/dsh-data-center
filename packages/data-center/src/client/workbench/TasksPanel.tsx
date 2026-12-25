/** Export tasks & artifacts: v2's TaskCenter surface, presented inside the restored results area. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { TaskStatusView } from '../../shared/types.ts'
import { toUiError } from '../api.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { formatBytes, formatClock, formatDuration, shortId } from './helpers.ts'
import { errorText } from './ui.tsx'
import { taskWarningCount } from './view-model.ts'

export function TasksPanel(): ReactNode {
  const { stores } = useWorkbench()
  const { tasks, ui } = stores
  const taskList = useStoreSelector(tasks.store, (state) => state.tasks)
  const tasksError = useStoreSelector(tasks.store, (state) => state.error)
  const [logs, setLogs] = useState<Readonly<Record<string, TaskStatusView>>>({})
  /** Last known warning count per task; survives collapsing the log so the badge stays on the card. */
  const [warnings, setWarnings] = useState<Readonly<Record<string, number>>>({})
  const [logBusy, setLogBusy] = useState<string>()
  const [logErrors, setLogErrors] = useState<Readonly<Record<string, string>>>({})
  /** Tasks whose log was already requested once: the automatic fetch never repeats for them. */
  const requested = useRef(new Set<string>())
  const fetchLog = useCallback(async (taskId: string): Promise<void> => {
    setLogErrors((current) => { const next = { ...current }; delete next[taskId]; return next })
    try {
      const status = await tasks.getTask(taskId)
      setLogs((current) => ({ ...current, [taskId]: status }))
      setWarnings((current) => ({ ...current, [taskId]: taskWarningCount(status) }))
    } catch (cause) { setLogErrors((current) => ({ ...current, [taskId]: errorText(toUiError(cause)) })) }
  }, [tasks])
  const loadLog = useCallback(async (taskId: string): Promise<void> => {
    setLogBusy(taskId)
    try { await fetchLog(taskId) } finally { setLogBusy(undefined) }
  }, [fetchLog])
  // A finished export's warnings (values written as NULL, …) live in its log, which the list does not
  // carry: fetch each one once so the card can show its ⚠ badge. A log the user collapsed is not
  // fetched again (the badge keeps the last count); the toggle fetches it on demand.
  useEffect(() => {
    const pending = taskList.filter((task) => task.state === 'succeeded' && task.kind === 'export' && logs[task.id] === undefined && !requested.current.has(task.id))
    if (pending.length === 0) return
    for (const task of pending) requested.current.add(task.id)
    void pending.reduce((chain, task) => chain.then(() => fetchLog(task.id)), Promise.resolve())
  }, [taskList, logs, fetchLog])
  const toggleLog = (taskId: string): void => {
    if (logs[taskId] !== undefined) { setLogs((current) => { const next = { ...current }; delete next[taskId]; return next }) }
    else void loadLog(taskId)
  }
  const eventText = (event: TaskStatusView['events'][number]): string => {
    const time = formatClock(event.at)
    switch (event.type) {
      case 'task/state': return t('{time}  状态 {state} · {message} · {progress}%', { time, state: stateLabel(event.state), message: event.message, progress: Math.round(event.progress * 100) })
      case 'task/log': return event.lossy === true
        ? t('{time}  [{level}] {text}（早期日志已省略）', { time, level: event.level, text: event.text })
        : t('{time}  [{level}] {text}', { time, level: event.level, text: event.text })
      case 'task/artifact': return t('{time}  产物 {filename} · {bytes} · {mime}', { time, filename: event.artifact.filename, bytes: formatBytes(event.artifact.bytes), mime: event.artifact.mime })
      case 'task/terminal': return t('{time}  结束 {state}{error} · {count} 个产物', { time, state: stateLabel(event.state), error: event.error === undefined ? '' : ` · [${event.error.code}] ${event.error.message}`, count: event.artifacts.length })
    }
  }
  const badge = (state: string): string => state === 'succeeded' ? 'dc-ok' : ['failed', 'cancelled', 'interrupted'].includes(state) ? 'dc-error' : 'dc-warn'
  const stateLabel = (state: string): string => {
    switch (state) {
      case 'queued': return t('排队中')
      case 'running': return t('运行中')
      case 'stopping': return t('停止中')
      case 'succeeded': return t('已完成')
      case 'failed': return t('失败')
      case 'cancelled': return t('已取消')
      case 'interrupted': return t('已中断')
      default: return state
    }
  }
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-tasks="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <strong>{t('导出任务与产物')}</strong>
        <span className="dc-muted">{t('任务由 Host 拥有，关闭页面不会取消；成功后产物可再次下载。')}</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void tasks.reload().then(() => ui.notify(t('任务列表已刷新。')))}>{t('刷新')}</button>
      </div>
      {tasksError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }} data-dc-tasks-error="">{errorText(tasksError)}</div>}
      <div style={{ overflow: 'auto', flex: 1, minHeight: 0, padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {taskList.length === 0 && <div className="dc-muted">{t('还没有任务。执行一条 SQL 后，在结果上方的「导出」菜单里创建 CSV / JSONL 导出任务。')}</div>}
        {taskList.map((task) => (
          <div key={task.id} style={{ borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', paddingBottom: 8 }} data-dc-task={task.id} data-dc-task-state={task.state}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong>{task.title}</strong><span className={badge(task.state)}>{stateLabel(task.state)}</span>
              <span className="dc-muted">{t('{message} · {progress}% · 行 {rows} · {bytes}', { message: task.message, progress: Math.round(task.progress * 100), rows: task.counters.rows ?? 0, bytes: formatBytes(task.counters.bytes) })}</span>
              <span style={{ flex: 1 }} />
              {(warnings[task.id] ?? 0) > 0 && (
                <button type="button" className="dc-btn dc-btn-ghost dc-warn" onClick={() => toggleLog(task.id)} title={t('查看任务日志中的警告')} data-dc-task-warnings={warnings[task.id]}>{t('⚠ {count} 条警告', { count: warnings[task.id] })}</button>
              )}
              {['queued', 'running', 'stopping'].includes(task.state) && <button type="button" className="dc-btn dc-btn-danger" disabled={task.state === 'stopping'} onClick={() => void tasks.cancelTask(task.id)} data-dc-task-cancel="">{t('取消任务')}</button>}
            </div>
            <div style={{ height: 4, background: 'var(--dsw-alias-bg-layer-1)', borderRadius: 2, margin: '4px 0', overflow: 'hidden' }}><div style={{ width: `${Math.round(Math.max(0, Math.min(1, task.progress)) * 100)}%`, height: '100%', background: 'var(--dsw-alias-state-business-primary)' }} /></div>
            {task.error !== undefined && <div className="dc-error" role="alert">[{task.error.code}] {task.error.message}{task.error.driverCode === undefined ? '' : ` (${task.error.driverCode})`}</div>}
            <div className="dc-muted">{t('id {id} · 创建 {created} · 目标 {connection} / {namespace} · {time}{elapsed}', {
              id: task.id, created: formatClock(task.createdAt), connection: task.scope.connectionId, namespace: task.scope.namespace.join('.') || 'default',
              time: formatClock(task.finishedAt ?? task.startedAt ?? task.createdAt),
              elapsed: task.finishedAt === undefined ? '' : t(' · 耗时 {duration}', { duration: formatDuration(task.finishedAt - task.createdAt) }),
            })}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
              <button type="button" className="dc-btn dc-btn-ghost" onClick={() => toggleLog(task.id)} disabled={logBusy === task.id} data-dc-task-log-toggle="">{logs[task.id] === undefined ? t('查看日志') : t('收起日志')}</button>
              {logs[task.id] !== undefined && <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void loadLog(task.id)} disabled={logBusy === task.id}>{t('刷新日志')}</button>}
              {logBusy === task.id && <span className="dc-muted">{t('正在读取任务日志…')}</span>}
              {logErrors[task.id] !== undefined && <span className="dc-error" role="alert">{logErrors[task.id]}</span>}
            </div>
            {logs[task.id] !== undefined && (
              <div className="dc-box dc-mono" style={{ marginTop: 4, padding: '4px 8px', maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 'calc(var(--dsh-terminal-font-size, 13px) - 2px)' }} data-dc-task-log="" data-dc-task-log-events={logs[task.id]!.events.length}>
                {logs[task.id]!.events.length === 0 ? t('任务尚无事件。') : logs[task.id]!.events.map((event) => <div key={event.seq} data-dc-task-log-event={event.type}>{eventText(event)}</div>)}
                {logs[task.id]!.resyncRequired === true && <div className="dc-warn">{t('部分早期事件已从 Host 环形缓冲中淘汰；这里只能显示保留下来的日志。')}</div>}
              </div>
            )}
            {task.artifacts.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 }}>{task.artifacts.map((artifact) => (
              <div key={artifact.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="dc-pill">{t('产物')}</span><span className="dc-mono">{artifact.filename}</span><span className="dc-muted">{t('{bytes} · {mime} · 过期 {expires} · {id}', { bytes: formatBytes(artifact.bytes), mime: artifact.mime, expires: formatClock(artifact.expiresAt), id: shortId(artifact.id) })}</span>
                <button type="button" className="dc-btn dc-btn-primary" onClick={() => void tasks.downloadArtifact(artifact)} data-dc-artifact-download="">{t('下载')}</button>
                <button type="button" className="dc-btn dc-btn-danger" onClick={() => void tasks.deleteArtifact(artifact)} data-dc-artifact-delete="">{t('删除产物')}</button>
              </div>
            ))}</div>}
          </div>
        ))}
      </div>
    </div>
  )
}
