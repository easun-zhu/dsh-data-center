/**
 * The result area's fixed 输出 tab: every server message (PostgreSQL NOTICE / WARNING, MySQL
 * warnings, PL/SQL compiler warnings, driver info) from every SQL tab's runs, newest last, with a
 * level filter, copy and 清空. It is a view on past events, not a record: nothing is persisted and
 * the list lives with the workbench bundle.
 */
import { useState, type ReactNode } from 'react'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import type { OutputEntry } from '../store/outputStore.ts'
import { useWorkbench } from './bridge.ts'
import { formatClock } from './helpers.ts'
import { copyText } from './ui.tsx'

type LevelFilter = 'all' | 'info' | 'notice' | 'warning'

export function outputLevelLabel(level: string): string {
  switch (level) {
    case 'info': return t('信息')
    case 'notice': return t('提示')
    case 'warning': return t('警告')
    default: return level
  }
}

export function outputLevelClass(level: string): string {
  return level === 'warning' ? 'dc-warn' : level === 'notice' ? 'dc-muted' : 'dc-muted'
}

export function outputEntryText(entry: OutputEntry): string {
  const head = [entry.code, entry.sqlState].filter((part): part is string => part !== undefined && part !== '')
  return `[${formatClock(entry.at)}] ${entry.level.toUpperCase()}${head.length === 0 ? '' : ` ${head.join(' ')}`}${entry.source === undefined ? '' : ` (${entry.source})}`}: ${entry.message}`
}

export function OutputPanel(): ReactNode {
  const { stores } = useWorkbench()
  const entries = useStoreSelector(stores.output.store, (state) => state.entries)
  const [filter, setFilter] = useState<LevelFilter>('all')
  const [copied, setCopied] = useState(false)
  const shown = filter === 'all' ? entries : entries.filter((entry) => entry.level === filter)
  const copyAll = async (): Promise<void> => {
    if (!(await copyText(shown.map(outputEntryText).join('\n')))) return
    setCopied(true)
    setTimeout(() => setCopied((current) => !current), 1500)
  }
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-output="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <strong>{t('输出')}</strong>
        <span className="dc-muted">{t('服务器返回的提示与警告（NOTICE、warning、编译警告）；来自所有 SQL 标签')}</span>
        <span style={{ flex: 1 }} />
        <span className="dc-muted" data-dc-output-count="">{t('{count} 条', { count: shown.length })}</span>
        <select className="dc-input" style={{ width: 'auto', padding: '0 6px' }} value={filter} aria-label={t('按级别过滤')} data-dc-output-filter="" onChange={(event) => setFilter(event.target.value as LevelFilter)}>
          <option value="all">{t('全部级别')}</option><option value="info">{t('信息')}</option><option value="notice">{t('提示')}</option><option value="warning">{t('警告')}</option>
        </select>
        <button type="button" className="dc-btn dc-btn-ghost" disabled={shown.length === 0} onClick={() => void copyAll()} data-dc-output-copy="">{copied ? t('已复制') : t('复制')}</button>
        <button type="button" className="dc-btn dc-btn-danger" disabled={entries.length === 0} onClick={() => stores.output.clear()} data-dc-output-clear="">{t('清空输出')}</button>
      </div>
      <div style={{ overflow: 'auto', flex: 1, minHeight: 0 }} data-dc-output-list="">
        {shown.length === 0 && <div className="dc-muted" style={{ padding: 10 }}>{entries.length === 0 ? t('还没有输出消息。执行带 NOTICE / 警告的语句（或 PL/SQL 块）后会出现在这里。') : t('这个级别下没有消息。')}</div>}
        {shown.map((entry) => {
          const code = [entry.code, entry.sqlState].filter((part): part is string => part !== undefined && part !== '').join(' ')
          return (
            <div key={entry.id} className="dc-output-row" data-dc-output-entry="" data-dc-output-level={entry.level} data-dc-output-id={entry.id}
              style={{ display: 'grid', gridTemplateColumns: 'auto auto auto 1fr', alignItems: 'baseline', gap: 8, padding: '3px 10px', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)' }}>
              <span className="dc-muted dc-mono" style={{ whiteSpace: 'nowrap' }} title={new Date(entry.at).toISOString()}>{formatClock(entry.at)}</span>
              <span className={outputLevelClass(entry.level)} style={{ whiteSpace: 'nowrap' }} data-dc-output-level-label="">{entry.level === 'warning' ? '⚠ ' : ''}{outputLevelLabel(entry.level)}</span>
              <span className="dc-muted dc-mono" style={{ whiteSpace: 'nowrap' }}>{code}</span>
              <span style={{ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} title={entry.message}>
                {entry.message}
                {entry.source !== undefined && <span className="dc-muted"> · {entry.source}</span>}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
