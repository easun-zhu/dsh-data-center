/**
 * 运行状态 (diagnostics): Host gauges, generations, sorted counters and the driver catalog. Polls
 * `api.diagnostics()` while the dialog is open and the tab is visible; the last good snapshot stays
 * on screen when a poll fails.
 */
import type { ReactNode } from 'react'
import { t } from '../../i18n.ts'
import { formatClock } from '../helpers.ts'
import { useDiagnostics, DIAGNOSTICS_POLL_MS, diagnosticsRows, type DiagnosticsApi, type DiagnosticsFeed } from '../diagnostics.ts'
import { errorText } from '../ui.tsx'

export function DiagnosticsSettings({ api }: { readonly api: DiagnosticsApi | undefined }): ReactNode {
  const feed = useDiagnostics(api, true)
  return (
    <div data-dc-settings="diagnostics" className="dc-settings-body">
      <div className="dc-diag" data-dc-diagnostics=""><DiagnosticsTables feed={feed} /></div>
    </div>
  )
}

function DiagnosticsTables({ feed }: { readonly feed: DiagnosticsFeed }): ReactNode {
  const { view, error, loading, refresh } = feed
  const rows = view === undefined ? undefined : diagnosticsRows(view)
  return (
    <>
      <div className="dc-diag-toolbar">
        <span className="dc-muted" data-dc-diagnostics-sampled="">
          {rows === undefined ? (loading ? t('正在读取诊断…') : t('尚无诊断快照')) : t('采样于 {time} · 每 {seconds} 秒自动刷新', { time: formatClock(rows.sampledAt), seconds: DIAGNOSTICS_POLL_MS / 1000 })}
        </span>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={refresh} disabled={loading} data-dc-diagnostics-refresh="">{loading ? t('刷新中…') : t('刷新')}</button>
      </div>
      {error !== undefined && <div className="dc-error" role="alert" data-dc-diagnostics-error="">{rows === undefined ? t('诊断读取失败：{error}', { error: errorText(error) }) : t('诊断读取失败（以下为上一次快照）：{error}', { error: errorText(error) })}</div>}
      {rows !== undefined && (
        <>
          <table className="dc-table" data-dc-diagnostics-metrics=""><thead><tr><th className="dc-th">{t('分类')}</th><th className="dc-th">{t('指标')}</th><th className="dc-th dc-diag-num">{t('值')}</th></tr></thead><tbody>
            {rows.metrics.map((row) => <tr key={row.key} data-dc-diag-metric={row.key}><td className="dc-td dc-muted">{row.group}</td><td className="dc-td">{row.label}</td><td className="dc-td dc-mono dc-diag-num">{row.value}</td></tr>)}
          </tbody></table>
          <div className="dc-muted dc-diag-caption">{t('工作台版本：')}<span className="dc-mono" data-dc-diagnostics-version="">{rows.version}</span></div>
          <div className="dc-muted dc-diag-caption">{t('Generation（{count}）', { count: rows.generations.length })}</div>
          <table className="dc-table" data-dc-diagnostics-generations=""><thead><tr><th className="dc-th">ID</th><th className="dc-th">{t('连接')}</th><th className="dc-th">{t('状态')}</th><th className="dc-th dc-diag-num">{t('租约')}</th></tr></thead><tbody>
            {rows.generations.length === 0
              ? <tr><td className="dc-td dc-muted" colSpan={4}>{t('没有活动的 generation')}</td></tr>
              : rows.generations.map((generation) => <tr key={generation.id} data-dc-diag-generation={generation.id}><td className="dc-td dc-mono">{generation.id}</td><td className="dc-td dc-mono">{generation.connectionId}</td><td className="dc-td">{generation.state}</td><td className="dc-td dc-mono dc-diag-num">{generation.leases}</td></tr>)}
          </tbody></table>
          <div className="dc-muted dc-diag-caption">{t('计数器（{count}，按键排序）', { count: rows.counters.length })}</div>
          <table className="dc-table" data-dc-diagnostics-counters=""><thead><tr><th className="dc-th">{t('计数器')}</th><th className="dc-th dc-diag-num">{t('值')}</th></tr></thead><tbody>
            {rows.counters.length === 0
              ? <tr><td className="dc-td dc-muted" colSpan={2}>{t('没有计数器')}</td></tr>
              : rows.counters.map((row) => <tr key={row.key} data-dc-diag-counter={row.key}><td className="dc-td dc-mono">{row.key}</td><td className="dc-td dc-mono dc-diag-num">{row.value}</td></tr>)}
          </tbody></table>
          <div className="dc-muted dc-diag-caption">{t('驱动（{count}）', { count: rows.drivers.length })}</div>
          <table className="dc-table" data-dc-diagnostics-drivers=""><thead><tr><th className="dc-th">ID</th><th className="dc-th">{t('版本')}</th><th className="dc-th">{t('名称')}</th><th className="dc-th">{t('产品')}</th></tr></thead><tbody>
            {rows.drivers.length === 0
              ? <tr><td className="dc-td dc-muted" colSpan={4}>{t('没有已安装的驱动')}</td></tr>
              : rows.drivers.map((row) => <tr key={row.id} data-dc-diag-driver={row.id}><td className="dc-td dc-mono">{row.id}</td><td className="dc-td dc-mono">{row.version}</td><td className="dc-td">{row.label}</td><td className="dc-td dc-diag-wrap">{row.products}</td></tr>)}
          </tbody></table>
        </>
      )}
    </>
  )
}
