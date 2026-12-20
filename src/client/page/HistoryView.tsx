/**
 * The execution history panel (M4 round 6, D29): the owner's manual runs as the Host kept them — newest
 * first, 100 at a time, 「更多」 for the next page, a connection filter, and per row 时间 · 耗时 · 状态 ·
 * SQL 首行 with 放到新标签 / 重新运行 / 复制 / 删除此条; 「清空」 asks first. Agent runs never appear
 * here (they are in the conversation log), and the switch lives in the settings. The panel reloads after
 * every run so the row that just finished shows its outcome.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { HistoryEntry } from '../../shared/index.ts'
import { errorText, useStore, type Workbench } from '../stores/index.ts'
import { ConfirmDialog, copyText, ui, type Translate } from '../views/index.ts'
import { firstLineOf } from './searchModel.ts'

function timeOf(at: number): string {
  const date = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function HistoryView(props: { readonly t: Translate; readonly workbench: Workbench; readonly onClose?: () => void }): ReactNode {
  const { t, workbench, onClose } = props
  const historyStore = workbench.history
  const history = useStore(historyStore)
  const connections = useStore(workbench.connections)
  const results = useStore(workbench.results)
  const [confirming, setConfirming] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)

  useEffect(() => { void historyStore.load(history.connectionId) }, [historyStore, history.connectionId])
  const firstRunning = useRef(true)
  // A run that just ended is a new row: reload (the `running` row settles with its outcome).
  const running = results.running
  useEffect(() => {
    if (firstRunning.current) { firstRunning.current = false; return }
    if (!running) void historyStore.load(history.connectionId)
  }, [running, historyStore, history.connectionId])

  const nameOf = (id: string): string => connections.items.find((item) => item.id === id)?.name ?? id
  /** The entry's connection becomes the working one, so the toolbar and status bar describe what is about to run (review P1-8). */
  const adopt = async (entry: HistoryEntry): Promise<void> => {
    if (entry.connectionId !== workbench.connections.getSnapshot().selectedId) await workbench.connections.activate(entry.connectionId)
    onClose?.()
  }
  const openInTab = async (entry: HistoryEntry): Promise<void> => {
    await adopt(entry)
    workbench.openSqlInEditor(entry.sql)
    const tab = workbench.editor.getSnapshot().tabs.find((candidate) => candidate.kind === 'sql' && candidate.text === entry.sql)
    if (tab !== undefined && entry.database !== '') workbench.editor.setDatabase(tab.id, entry.connectionId, entry.database)
  }
  const rerun = async (entry: HistoryEntry): Promise<void> => {
    await adopt(entry)
    await workbench.runSql(entry.connectionId, entry.sql, undefined, entry.database === '' ? null : entry.database)
  }
  const copy = async (entry: HistoryEntry): Promise<void> => {
    if (!(await copyText(entry.sql))) { workbench.results.reportNotice(t('value.copyFailed')); return }
    setCopied(entry.key)
    setTimeout(() => { setCopied((current) => (current === entry.key ? null : current)) }, 1500)
  }

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-history="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <span className="dc-muted">{t('history.note')}</span>
        <span style={{ flex: 1 }} />
        <select className="dc-input" style={{ width: 'auto', padding: '0 6px' }} value={history.connectionId ?? ''} aria-label={t('history.filter')} data-dc-history-filter=""
          onChange={(event) => { void historyStore.load(event.target.value === '' ? null : event.target.value) }}>
          <option value="">{t('history.allConnections')}</option>
          {connections.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <button type="button" className="dc-btn dc-btn-danger" disabled={history.entries.length === 0} onClick={() => setConfirming(true)} data-dc-history-clear="">{t('history.clear')}</button>
      </div>
      {history.options !== null && !history.options.enabled && (
        <div className="dc-muted" style={{ padding: '4px 10px', flex: 'none' }} data-dc-history-disabled="">{t('history.disabled')}</div>
      )}
      {history.error !== null && <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} role="alert" data-dc-history-error="">{errorText(history.error)}</div>}
      <div style={ui.scroll}>
        {history.entries.length === 0 && !history.loading && <div className="dc-muted" style={{ padding: 10 }}>{t('history.empty')}</div>}
        {history.entries.map((entry) => (
          <div key={entry.key} data-dc-history-row="" data-dc-history-state={entry.state} data-dc-history-key={entry.key}
            style={{ display: 'grid', gridTemplateColumns: 'auto auto auto 1fr auto', alignItems: 'center', gap: 8, padding: '3px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)' }}>
            <span className="dc-muted dc-mono" style={{ whiteSpace: 'nowrap' }} title={new Date(entry.at).toISOString()}>{timeOf(entry.at)}</span>
            <span className="dc-muted" style={{ whiteSpace: 'nowrap' }}>{entry.durationMs === undefined ? '' : t('results.duration', { ms: entry.durationMs })}</span>
            <span className={entry.state === 'failed' ? 'dc-error' : entry.state === 'running' ? 'dc-muted' : 'dc-ok'} style={{ whiteSpace: 'nowrap' }} title={entry.error?.code}>
              {t(`history.state.${entry.state}`)}{entry.error !== undefined ? ` · ${entry.error.code}` : ''}
            </span>
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${nameOf(entry.connectionId)}${entry.database === '' ? '' : ` · ${entry.database}`}\n${entry.sql}`}>
              <span className="dc-muted">{nameOf(entry.connectionId)}{entry.database === '' ? '' : ` · ${entry.database}`} · </span>
              <span className="dc-mono">{firstLineOf(entry.sql)}</span>
              {entry.truncated ? <span className="dc-muted"> {t('history.truncated')}</span> : null}
            </span>
            <span style={{ display: 'flex', gap: 2, whiteSpace: 'nowrap' }}>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { void openInTab(entry) }} title={t('history.openTab')} data-dc-history-open="">{t('history.openTab')}</button>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { void rerun(entry) }} title={t('history.rerun')} data-dc-history-rerun="">{t('history.rerun')}</button>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { void copy(entry) }} title={t('history.copy')} data-dc-history-copy="">{copied === entry.key ? t('connections.table.copied') : t('history.copy')}</button>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { void historyStore.remove(entry.key) }} title={t('history.delete')} aria-label={t('history.delete')} data-dc-history-delete="">×</button>
            </span>
          </div>
        ))}
        {history.entries.length > 0 && (
          <div style={{ padding: '6px 10px', display: 'flex', justifyContent: 'center' }}>
            {history.exhausted
              ? <span className="dc-muted">{t('history.end')}</span>
              : <button type="button" className="dc-btn dc-btn-ghost" disabled={history.loading} onClick={() => { void historyStore.more() }} data-dc-history-more="">{t('history.more')}</button>}
          </div>
        )}
      </div>
      {confirming && (
        <ConfirmDialog title={t('history.clearTitle')} confirmLabel={t('history.clear')} cancelLabel={t('connections.cancel')} danger
          onConfirm={() => { setConfirming(false); void historyStore.clear() }} onCancel={() => setConfirming(false)}>
          <div>{t('history.clearBody', { n: history.entries.length })}</div>
        </ConfirmDialog>
      )}
    </div>
  )
}
