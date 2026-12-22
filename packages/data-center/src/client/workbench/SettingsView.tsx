/** Settings section in the old card-less layout: live AI policy first, then workbench preferences and results. */
import { useEffect, useState, type ReactNode } from 'react'
import type { AiPolicySettings, FormatPreferences } from '../../shared/types.ts'
import { useStoreSelector } from '../store/react.ts'
import type { PreferencesStore } from '../store/preferencesStore.ts'
import { ConfirmDialog, errorText, ui } from './ui.tsx'
import { toUiError, type UiError } from '../api.ts'

const SWITCHES: readonly { readonly key: keyof AiPolicySettings; readonly label: string }[] = [
  { key: 'allowInsert', label: '允许 AI 执行 INSERT' }, { key: 'allowUpdate', label: '允许 AI 执行 UPDATE' }, { key: 'allowDelete', label: '允许 AI 执行 DELETE' },
  { key: 'allowCreate', label: '允许 AI 执行 CREATE' }, { key: 'allowAlter', label: '允许 AI 执行 ALTER' }, { key: 'allowDrop', label: '允许 AI 执行 DROP / TRUNCATE' },
  { key: 'allowGrant', label: '允许 AI 执行 GRANT / REVOKE' }, { key: 'allowCall', label: '允许 AI 调用存储过程 / 函数' }, { key: 'allowMaintain', label: '允许 AI 维护操作' },
  { key: 'allowOther', label: '允许 AI 执行无法归类的语句（不建议）' }, { key: 'confirmBeforeRun', label: '允许的类别执行前仍需审批' }, { key: 'confirmNoWhere', label: '无 WHERE 的 UPDATE / DELETE 必须审批' },
]
const FETCH_SIZES: readonly number[] = [50, 100, 200, 500, 1000, 2000, 5000]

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

/** Mounted by the workbench and by the standalone settings entry; both drive the same single preferences writer. */
export function SettingsView({ preferences }: { readonly preferences: PreferencesStore }): ReactNode {
  const prefs = useStoreSelector(preferences.store, (state) => state.prefs)
  const policy = useStoreSelector(preferences.store, (state) => state.policy)
  const configError = useStoreSelector(preferences.store, (state) => state.configError)
  const saving = useStoreSelector(preferences.store, (state) => state.saving)
  const [confirmingClear, setConfirmingClear] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)
  const [historyError, setHistoryError] = useState<UiError>()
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
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10, cursor: 'pointer' }} onClick={() => setStorageOpen((value) => !value)} data-dc-runtime-toggle="">部署 Config 生效值 {storageOpen ? '▾' : '▸'}</h4>
      {storageOpen && <>
        <p className="dc-muted" style={{ margin: 0 }}>来源：{prefs.runtime.source}；运行时字段在下一操作边界生效，不追溯截断已开始的驱动调用。</p>
        <table className="dc-table"><thead><tr><th className="dc-th">项</th><th className="dc-th">生效值</th><th className="dc-th">最小</th><th className="dc-th">最大</th><th className="dc-th">默认</th></tr></thead><tbody>
          {Object.entries(prefs.runtime.limits).map(([key, value]) => <tr key={key}><td className="dc-td dc-mono">{key}</td><td className="dc-td">{value}</td><td className="dc-td">{prefs.runtime.ranges[key]?.min}</td><td className="dc-td">{prefs.runtime.ranges[key]?.max}</td><td className="dc-td">{prefs.runtime.ranges[key]?.defaultValue}</td></tr>)}
        </tbody></table>
      </>}
      {configError !== undefined && <div className="dc-error" role="alert">{configError}</div>}
      {historyError !== undefined && <div className="dc-error" role="alert">清空历史失败：{errorText(historyError)}</div>}
      {confirmingClear && (
        <ConfirmDialog title="清空执行历史" confirmLabel="清空历史" cancelLabel="取消" danger onConfirm={() => void clear()} onCancel={() => setConfirmingClear(false)}>
          <div>删除全部手动执行历史？此操作不可撤销。审计日志不受影响。</div>
        </ConfirmDialog>
      )}
    </section>
  )
}
