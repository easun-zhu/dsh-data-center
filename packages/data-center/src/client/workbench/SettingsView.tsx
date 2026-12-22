/** Settings section in the old card-less layout: live AI policy first, then workbench preferences, results and runtime diagnostics. */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type { AiPolicySettings, FormatPreferences } from '../../shared/types.ts'
import { useStoreSelector } from '../store/react.ts'
import type { PreferencesStore } from '../store/preferencesStore.ts'
import { ConfirmDialog, errorText, ui } from './ui.tsx'
import { toUiError, type UiError } from '../api.ts'
import { DIAGNOSTICS_POLL_MS, diagnosticsRows, useDiagnostics, type DiagnosticsApi, type DiagnosticsFeed } from './workbench-hooks.ts'
import { formatClock } from './helpers.ts'

const SWITCHES: readonly { readonly key: keyof AiPolicySettings; readonly label: string }[] = [
  { key: 'allowInsert', label: '允许 AI 执行 INSERT' }, { key: 'allowUpdate', label: '允许 AI 执行 UPDATE' }, { key: 'allowDelete', label: '允许 AI 执行 DELETE' },
  { key: 'allowCreate', label: '允许 AI 执行 CREATE' }, { key: 'allowAlter', label: '允许 AI 执行 ALTER' }, { key: 'allowDrop', label: '允许 AI 执行 DROP / TRUNCATE' },
  { key: 'allowGrant', label: '允许 AI 执行 GRANT / REVOKE' }, { key: 'allowCall', label: '允许 AI 调用存储过程 / 函数' }, { key: 'allowMaintain', label: '允许 AI 维护操作' },
  { key: 'allowOther', label: '允许 AI 执行无法归类的语句（不建议）' }, { key: 'confirmBeforeRun', label: '允许的类别执行前仍需审批' }, { key: 'confirmNoWhere', label: '无 WHERE 的 UPDATE / DELETE 必须审批' },
]
const FETCH_SIZES: readonly number[] = [50, 100, 200, 500, 1000, 2000, 5000]
/** A real button that reads like the `.dc-header` section titles it used to be. */
const DISCLOSURE_STYLE: CSSProperties = {
  paddingLeft: 0, paddingTop: 10, cursor: 'pointer', border: 0, background: 'transparent',
  width: '100%', textAlign: 'left', fontFamily: 'inherit',
}

function NumberField(props: { readonly label: string; readonly value: number; readonly min: number; readonly max: number; readonly onCommit: (value: number) => void; readonly testId: string }): ReactNode {
  const [text, setText] = useState(String(props.value))
  useEffect(() => { setText(String(props.value)) }, [props.value])
  const commit = (): void => {
    const parsed = Number(text)
    if (!Number.isFinite(parsed)) { setText(String(props.value)); return }
    const clamped = Math.min(props.max, Math.max(props.min, Math.trunc(parsed)))
    setText(String(clamped))
    if (clamped !== props.value) props.onCommit(clamped)
  }
  return (
    <label style={ui.row}>
      <span className="dc-label" style={{ width: 142 }}>{props.label}</span>
      <input type="number" className="dc-input" style={{ width: 120 }} value={text} min={props.min} max={props.max} data-dc-results-field={props.testId}
        onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit() } }} />
    </label>
  )
}

/**
 * "运行状态（诊断）": Host gauges, generations, sorted counters, driver catalog and version. Polls
 * while mounted; the last good snapshot stays on screen when a poll fails.
 */
function DiagnosticsSection({ feed }: { readonly feed: DiagnosticsFeed }): ReactNode {
  const { view, error, loading, refresh } = feed
  const rows = view === undefined ? undefined : diagnosticsRows(view)
  return (
    <div className="dc-diag" data-dc-diagnostics="">
      <div className="dc-diag-toolbar">
        <span className="dc-muted" data-dc-diagnostics-sampled="">
          {rows === undefined ? (loading ? '正在读取诊断…' : '尚无诊断快照') : `采样于 ${formatClock(rows.sampledAt)} · 每 ${DIAGNOSTICS_POLL_MS / 1000} 秒自动刷新`}
        </span>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={refresh} disabled={loading} data-dc-diagnostics-refresh="">{loading ? '刷新中…' : '刷新'}</button>
      </div>
      {error !== undefined && <div className="dc-error" role="alert" data-dc-diagnostics-error="">诊断读取失败{rows === undefined ? '' : '（以下为上一次快照）'}：{errorText(error)}</div>}
      {rows !== undefined && (
        <>
          <table className="dc-table" data-dc-diagnostics-metrics=""><thead><tr><th className="dc-th">分类</th><th className="dc-th">指标</th><th className="dc-th dc-diag-num">值</th></tr></thead><tbody>
            {rows.metrics.map((row) => <tr key={row.key} data-dc-diag-metric={row.key}><td className="dc-td dc-muted">{row.group}</td><td className="dc-td">{row.label}</td><td className="dc-td dc-mono dc-diag-num">{row.value}</td></tr>)}
          </tbody></table>
          <div className="dc-muted dc-diag-caption">工作台版本：<span className="dc-mono" data-dc-diagnostics-version="">{rows.version}</span></div>
          <div className="dc-muted dc-diag-caption">Generation（{rows.generations.length}）</div>
          <table className="dc-table" data-dc-diagnostics-generations=""><thead><tr><th className="dc-th">ID</th><th className="dc-th">连接</th><th className="dc-th">状态</th><th className="dc-th dc-diag-num">租约</th></tr></thead><tbody>
            {rows.generations.length === 0
              ? <tr><td className="dc-td dc-muted" colSpan={4}>没有活动的 generation</td></tr>
              : rows.generations.map((generation) => <tr key={generation.id} data-dc-diag-generation={generation.id}><td className="dc-td dc-mono">{generation.id}</td><td className="dc-td dc-mono">{generation.connectionId}</td><td className="dc-td">{generation.state}</td><td className="dc-td dc-mono dc-diag-num">{generation.leases}</td></tr>)}
          </tbody></table>
          <div className="dc-muted dc-diag-caption">计数器（{rows.counters.length}，按键排序）</div>
          <table className="dc-table" data-dc-diagnostics-counters=""><thead><tr><th className="dc-th">计数器</th><th className="dc-th dc-diag-num">值</th></tr></thead><tbody>
            {rows.counters.length === 0
              ? <tr><td className="dc-td dc-muted" colSpan={2}>没有计数器</td></tr>
              : rows.counters.map((row) => <tr key={row.key} data-dc-diag-counter={row.key}><td className="dc-td dc-mono">{row.key}</td><td className="dc-td dc-mono dc-diag-num">{row.value}</td></tr>)}
          </tbody></table>
          <div className="dc-muted dc-diag-caption">驱动（{rows.drivers.length}）</div>
          <table className="dc-table" data-dc-diagnostics-drivers=""><thead><tr><th className="dc-th">ID</th><th className="dc-th">版本</th><th className="dc-th">名称</th><th className="dc-th">产品</th></tr></thead><tbody>
            {rows.drivers.length === 0
              ? <tr><td className="dc-td dc-muted" colSpan={4}>没有已安装的驱动</td></tr>
              : rows.drivers.map((row) => <tr key={row.id} data-dc-diag-driver={row.id}><td className="dc-td dc-mono">{row.id}</td><td className="dc-td dc-mono">{row.version}</td><td className="dc-td">{row.label}</td><td className="dc-td dc-diag-wrap">{row.products}</td></tr>)}
          </tbody></table>
        </>
      )}
    </div>
  )
}

export interface SettingsViewProps {
  readonly preferences: PreferencesStore
  /**
   * Diagnostics source for the "运行状态（诊断）" section. Pass the same object on every render (as
   * `createDatabaseApi` returns): a new identity restarts the poll. Omitted → section not rendered.
   */
  readonly api?: DiagnosticsApi
}

/** Mounted by the workbench and by the standalone settings entry; both drive the same single preferences writer. */
export function SettingsView({ preferences, api }: SettingsViewProps): ReactNode {
  const prefs = useStoreSelector(preferences.store, (state) => state.prefs)
  const policy = useStoreSelector(preferences.store, (state) => state.policy)
  const configError = useStoreSelector(preferences.store, (state) => state.configError)
  const saving = useStoreSelector(preferences.store, (state) => state.saving)
  const [confirmingClear, setConfirmingClear] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)
  const [historyError, setHistoryError] = useState<UiError>()
  // Open by default so the section is useful on arrival; collapsing it also stops the poll.
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(true)
  const diagnostics = useDiagnostics(api, diagnosticsOpen)
  const clear = async (): Promise<void> => { setConfirmingClear(false); setHistoryError(undefined); try { await preferences.clearHistory() } catch (cause) { setHistoryError(toUiError(cause)) } }
  if (prefs === undefined || policy === undefined) return <section data-dc-settings="" className="dc-panel dc-muted" style={{ padding: 12 }}>正在读取设置…</section>
  return (
    <section data-dc-settings="" className="dc-panel" style={{ padding: 12, maxWidth: 620, gap: 6, flex: 1, overflow: 'auto' }}>
      <h3 className="dc-title">数据库 · AI 策略</h3>
      <p className="dc-muted" style={{ margin: 0 }}>以下开关只限制 AI。你在工作台手动执行不受这些开关限制，但仍受连接只读设置和数据库账号权限约束。</p>
      <p className="dc-muted" style={{ margin: 0 }}>策略存放在本机，修改后立即作用于下一次 AI 执行，不需要重载插件。当前修订 {policy.revision}。{saving ? ' · 保存中…' : ''}</p>
      {SWITCHES.map(({ key, label }) => (
        <label key={key} style={ui.row}>
          <input type="checkbox" checked={policy[key]} disabled={saving} onChange={(event) => { void preferences.savePolicy({ [key]: event.target.checked }) }} />
          <span>{label}</span>
        </label>
      ))}
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-workbench="">工作台偏好</h4>
      <p className="dc-muted" style={{ margin: 0 }}>「格式化」的样式，存在本机的 DSH 工作区偏好中。</p>
      <label style={ui.row}>
        <span className="dc-label" style={{ width: 142 }}>关键字大小写</span>
        <select className="dc-input" style={{ width: 'auto' }} value={prefs.preferences.format.keywordCase} data-dc-format-keyword-case=""
          onChange={(event) => { void preferences.savePatch({ format: { keywordCase: event.target.value as FormatPreferences['keywordCase'] } }) }}>
          {(['upper', 'lower', 'preserve'] as const).map((value) => <option key={value} value={value}>{value === 'upper' ? '大写（SELECT）' : value === 'lower' ? '小写（select）' : '保持原样'}</option>)}
        </select>
      </label>
      <label style={ui.row}>
        <span className="dc-label" style={{ width: 142 }}>缩进</span>
        <select className="dc-input" style={{ width: 'auto' }} value={String(prefs.preferences.format.indent)} data-dc-format-indent=""
          onChange={(event) => { void preferences.savePatch({ format: { indent: (event.target.value === 'tab' ? 'tab' : Number(event.target.value)) as FormatPreferences['indent'] } }) }}>
          {(['2', '4', 'tab'] as const).map((value) => <option key={value} value={value}>{value === 'tab' ? 'Tab' : `${value} 空格`}</option>)}
        </select>
      </label>
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-results="">结果集</h4>
      <p className="dc-muted" style={{ margin: 0 }}>每次取回的行数，以及单个结果最多保留多少行 / 多少 MB（先到为准）；所有结果合计受部署预算限制。「继续获取」「查看全部」和导出都受此限制，大表请缩小查询范围。</p>
      <label style={ui.row}>
        <span className="dc-label" style={{ width: 142 }}>每次取回</span>
        <select className="dc-input" style={{ width: 'auto' }} value={String(prefs.preferences.results.fetchSize)} data-dc-results-fetch-size=""
          onChange={(event) => { void preferences.savePatch({ results: { fetchSize: Number(event.target.value) } }) }}>
          {!FETCH_SIZES.includes(prefs.preferences.results.fetchSize) && <option value={prefs.preferences.results.fetchSize}>{prefs.preferences.results.fetchSize} 行</option>}
          {FETCH_SIZES.map((value) => <option key={value} value={value}>{value} 行</option>)}
        </select>
      </label>
      <NumberField label="单结果行数上限" value={prefs.preferences.results.maxRows} min={1000} max={1_000_000} testId="max-rows" onCommit={(value) => { void preferences.savePatch({ results: { maxRows: value } }) }} />
      <NumberField label="单结果大小上限（MB）" value={prefs.preferences.results.maxMb} min={8} max={4096} testId="max-mb" onCommit={(value) => { void preferences.savePatch({ results: { maxMb: value } }) }} />
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-history="">执行历史</h4>
      <p className="dc-muted" style={{ margin: 0 }}>记录你在工作台手动运行的 SQL 原文（含语句里的字面量数据）到本机 DSH 的工作区存储，注意敏感信息；可关闭、可清空。AI 运行不记录。</p>
      <label style={ui.row}>
        <input type="checkbox" checked={prefs.preferences.historyEnabled} data-dc-history-enabled="" disabled={saving}
          onChange={(event) => { void preferences.savePatch({ historyEnabled: event.target.checked }) }} />
        <span>记录我手动运行的 SQL</span>
      </label>
      <div><button type="button" className="dc-btn dc-btn-danger" onClick={() => setConfirmingClear(true)} data-dc-settings-history-clear="">清空历史</button></div>
      <button type="button" className="dc-header" style={DISCLOSURE_STYLE} aria-expanded={storageOpen} aria-controls="dc-runtime-config" onClick={() => setStorageOpen((value) => !value)} data-dc-runtime-toggle="">部署 Config 生效值 <span aria-hidden="true">{storageOpen ? '▾' : '▸'}</span></button>
      {storageOpen && <div id="dc-runtime-config">
        <p className="dc-muted" style={{ margin: 0 }}>来源：{prefs.runtime.source}；运行时字段在下一操作边界生效，不追溯截断已开始的驱动调用。</p>
        <table className="dc-table"><thead><tr><th className="dc-th">项</th><th className="dc-th">生效值</th><th className="dc-th">最小</th><th className="dc-th">最大</th><th className="dc-th">默认</th></tr></thead><tbody>
          {Object.entries(prefs.runtime.limits).map(([key, value]) => <tr key={key}><td className="dc-td dc-mono">{key}</td><td className="dc-td">{value}</td><td className="dc-td">{prefs.runtime.ranges[key]?.min}</td><td className="dc-td">{prefs.runtime.ranges[key]?.max}</td><td className="dc-td">{prefs.runtime.ranges[key]?.defaultValue}</td></tr>)}
        </tbody></table>
      </div>}
      {configError !== undefined && <div className="dc-error" role="alert">{configError}</div>}
      {historyError !== undefined && <div className="dc-error" role="alert">清空历史失败：{errorText(historyError)}</div>}
      {api !== undefined && (
        <>
          <button type="button" className="dc-header" style={DISCLOSURE_STYLE} aria-expanded={diagnosticsOpen} aria-controls="dc-diagnostics-section" onClick={() => setDiagnosticsOpen((value) => !value)} data-dc-diagnostics-toggle="">运行状态（诊断） <span aria-hidden="true">{diagnosticsOpen ? '▾' : '▸'}</span></button>
          {diagnosticsOpen && <div id="dc-diagnostics-section"><DiagnosticsSection feed={diagnostics} /></div>}
        </>
      )}
      {confirmingClear && (
        <ConfirmDialog title="清空执行历史" confirmLabel="清空历史" cancelLabel="取消" danger onConfirm={() => void clear()} onCancel={() => setConfirmingClear(false)}>
          <div>删除全部手动执行历史？此操作不可撤销。审计日志不受影响。</div>
        </ConfirmDialog>
      )}
    </section>
  )
}
