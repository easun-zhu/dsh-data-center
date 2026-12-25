/** User execution history: the old strip with connection filter, open / rerun / copy and clear. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { HistoryRecord } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { formatDuration } from './helpers.ts'
import { ConfirmDialog, copyText, ui } from './ui.tsx'
import { ErrorCard } from './ErrorCard.tsx'
import { errorKindLabel, type ErrorSource } from './error-facts.ts'

function historyErrorOf(entry: HistoryRecord): ErrorSource | undefined { return entry.error }

function timeOf(at: number): string {
  const date = new Date(at); const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
function firstLineOf(sql: string): string { return sql.split('\n').find((line) => line.trim() !== '')?.trim().slice(0, 180) ?? '' }

/** `onClose` runs after "放到新标签" / "重新运行" moved the user on (the result pane leaves the history tab). */
export function HistoryPanel({ onClose }: { readonly onClose?: () => void }): ReactNode {
  const { commands, stores } = useWorkbench()
  const { connections, editor, runs, preferences } = stores
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const historyTick = useStoreSelector(runs.store, (state) => state.historyTick)
  const prefs = useStoreSelector(preferences.store, (state) => state.prefs)
  const [connectionId, setConnectionId] = useState('')
  const [entries, setEntries] = useState<readonly HistoryRecord[]>([])
  const [nextBefore, setNextBefore] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<UiError>()
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState<HistoryRecord>()
  const [copied, setCopied] = useState('')
  const tick = useRef(historyTick)

  const load = async (before: string | undefined, append: boolean): Promise<void> => {
    setLoading(true); setError(undefined)
    try {
      const page = await commands.history.list({ limit: 100, ...(connectionId === '' ? {} : { connectionId }), ...(before === undefined ? {} : { before }) })
      setEntries((current) => append ? [...current, ...page.items] : page.items)
      setNextBefore(page.nextBefore)
    } catch (cause) { setError(toUiError(cause)) } finally { setLoading(false) }
  }
  useEffect(() => { void load(undefined, false) }, [commands, connectionId, historyTick])
  useEffect(() => { if (tick.current !== historyTick) { tick.current = historyTick } }, [historyTick])

  const copy = async (entry: HistoryRecord): Promise<void> => { if (await copyText(entry.sql)) { setCopied(entry.id); setTimeout(() => setCopied((current) => current === entry.id ? '' : current), 1500) } }
  const confirmClear = async (): Promise<void> => {
    setConfirming(false)
    try { await preferences.clearHistory(); setEntries([]); setNextBefore(undefined) } catch (cause) { setError(toUiError(cause)) }
  }
  const confirmDelete = async (): Promise<void> => {
    const entry = deleting
    setDeleting(undefined)
    if (entry === undefined) return
    try {
      await commands.history.remove(entry.id)
      setEntries((current) => current.filter((candidate) => candidate.id !== entry.id))
      // `nextBefore` may have pointed at the entry just removed; Host then can't find the cursor
      // and would return the first page again as "more". Reload from the top so the cursor is
      // derived from a page that still exists.
      await load(undefined, false)
    } catch (cause) { setError(toUiError(cause)) }
  }
  const outcomeClass = (entry: HistoryRecord): string => entry.outcome === 'failed' ? 'dc-error' : entry.outcome === 'cancelled' ? 'dc-muted' : 'dc-ok'
  const outcomeLabel = (entry: HistoryRecord): string => entry.outcome === 'completed' ? t('完成') : entry.outcome === 'cancelled' ? t('已取消') : t('失败')

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-history="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <span className="dc-muted">{t('只记录你手动运行的 SQL；AI 运行在会话日志里')}</span>
        <span style={{ flex: 1 }} />
        <select className="dc-input" style={{ width: 'auto', padding: '0 6px' }} value={connectionId} aria-label={t('按连接过滤')} data-dc-history-filter="" onChange={(event) => setConnectionId(event.target.value)}>
          <option value="">{t('全部连接')}</option>{connectionList.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <button type="button" className="dc-btn dc-btn-danger" disabled={entries.length === 0} onClick={() => setConfirming(true)} data-dc-history-clear="">{t('清空历史')}</button>
      </div>
      {prefs !== undefined && !prefs.preferences.historyEnabled && <div className="dc-muted" style={{ padding: '4px 10px', flex: 'none' }} data-dc-history-disabled="">{t('执行历史已关闭（设置里可重新开启）；下面是关闭前留下的记录。')}</div>}
      {error !== undefined && <ErrorCard error={error} testId="data-dc-history-error" />}
      <div style={ui.scroll}>
        {!loading && entries.length === 0 && <div className="dc-muted" style={{ padding: 10 }}>{t('还没有历史记录')}</div>}
        {entries.map((entry) => (
          (() => {
            const failure = historyErrorOf(entry)
            return (
          <div key={entry.id} data-dc-history-row="" data-dc-history-state={entry.outcome} data-dc-history-key={entry.id} style={{ display: 'grid', gridTemplateColumns: 'auto auto auto 1fr auto', alignItems: 'center', gap: 8, padding: '3px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)' }}>
            <span className="dc-muted dc-mono" style={{ whiteSpace: 'nowrap' }} title={new Date(entry.at).toISOString()}>{timeOf(entry.at)}</span>
            <span className="dc-muted" style={{ whiteSpace: 'nowrap' }}>{formatDuration(entry.durationMs)}</span>
            <span className={outcomeClass(entry)} style={{ whiteSpace: 'nowrap' }} title={entry.error?.kind ?? entry.error?.code}>{outcomeLabel(entry)}{entry.error !== undefined ? ` · ${errorKindLabel(entry.error.kind ?? entry.error.code)}` : ''}</span>
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${entry.connectionName}\n${entry.sql}`}>
              <span className="dc-muted">{entry.connectionName} · </span><span className="dc-mono">{firstLineOf(entry.sql)}</span>{entry.truncated === true && <span className="dc-muted">{t('（SQL 已截断）')}</span>}
            </span>
            <span style={{ display: 'flex', gap: 2, whiteSpace: 'nowrap' }}>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { editor.openSqlInTab(entry.sql, undefined, entry.connectionId); onClose?.() }} data-dc-history-open="">{t('放到新标签')}</button>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { runs.rerun(entry.connectionId, entry.sql); onClose?.() }} data-dc-history-rerun="">{t('重新运行')}</button>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => void copy(entry)} data-dc-history-copy="">{copied === entry.id ? t('已复制') : t('复制')}</button>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => setDeleting(entry)} data-dc-history-delete="" title={t('只删除这一条历史记录（不影响其他记录与审计）')}>{t('删除')}</button>
            </span>
            {failure !== undefined && <div style={{ gridColumn: '1 / -1', minWidth: 0 }}><ErrorCard error={failure} compact /></div>}
          </div>
            )
          })()
        ))}
        {entries.length > 0 && (
          <div style={{ padding: '6px 10px', display: 'flex', justifyContent: 'center' }}>
            {nextBefore === undefined ? <span className="dc-muted">{t('没有更早的记录了')}</span> : <button type="button" className="dc-btn dc-btn-ghost" disabled={loading} onClick={() => void load(nextBefore, true)} data-dc-history-more="">{loading ? t('正在读取…') : t('更多')}</button>}
          </div>
        )}
      </div>
      {confirming && (
        <ConfirmDialog title={t('清空执行历史')} confirmLabel={t('清空历史')} cancelLabel={t('取消')} danger onConfirm={() => void confirmClear()} onCancel={() => setConfirming(false)}>
          <div>{t('删除全部 {count} 条已加载的历史记录？此操作不可撤销。关闭历史后若还有更早记录，清空会清空全部用户历史。', { count: entries.length })}</div>
        </ConfirmDialog>
      )}
      {deleting !== undefined && (
        <ConfirmDialog title={t('删除历史记录')} confirmLabel={t('删除')} cancelLabel={t('取消')} danger onConfirm={() => void confirmDelete()} onCancel={() => setDeleting(undefined)}>
          <div>{t('删除这条历史记录？{sql}', { sql: firstLineOf(deleting.sql) })}</div>
        </ConfirmDialog>
      )}
    </div>
  )
}
