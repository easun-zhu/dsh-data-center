/** Settings section in the old card-less layout: live AI policy first, then workbench preferences, results and runtime diagnostics. */
import { Fragment, useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type { AiPolicySettings, FormatPreferences, PresetCapabilities } from '../../shared/types.ts'
import { PRESET_CAPABILITIES_DEFAULTS } from '../../shared/preset-capabilities.ts'
import { currentUiLocale, setUiLocale, t } from '../i18n.ts'
import { useUiLocaleRevision } from '../i18n-react.ts'
import { useStoreSelector } from '../store/react.ts'
import type { PreferencesStore } from '../store/preferencesStore.ts'
import { ConfirmDialog, errorText, ui } from './ui.tsx'
import { toUiError, type UiError } from '../api.ts'
import { DIAGNOSTICS_POLL_MS, diagnosticsRows, useDiagnostics, type DiagnosticsApi, type DiagnosticsFeed } from './diagnostics.ts'
import { useDriverRegistry, type SettingsApi } from './driver-registry.ts'
import { DriverRegistryPanel } from './DriverRegistryPanel.tsx'
import { ErrorCard } from './ErrorCard.tsx'
import { formatClock } from './helpers.ts'
import { formatLimitMs, formatLimitValue, groupLimits, LIMIT_KEYS, limitGroupLabel, limitMeta, RUNTIME_SETTING_DEFAULTS, type LimitMeta } from './limit-labels.ts'

/** The SQL-category switches; `presetCapabilities` is a group of its own below, never one checkbox. */
type PolicySwitchKey = Exclude<keyof AiPolicySettings, 'presetCapabilities'>
function policySwitches(): readonly { readonly key: PolicySwitchKey; readonly label: string }[] {
  return [
    { key: 'allowInsert', label: t('允许 AI 执行 INSERT') }, { key: 'allowUpdate', label: t('允许 AI 执行 UPDATE') }, { key: 'allowDelete', label: t('允许 AI 执行 DELETE') },
    { key: 'allowCreate', label: t('允许 AI 执行 CREATE') }, { key: 'allowAlter', label: t('允许 AI 执行 ALTER') }, { key: 'allowDrop', label: t('允许 AI 执行 DROP / TRUNCATE') },
    { key: 'allowGrant', label: t('允许 AI 执行 GRANT / REVOKE') }, { key: 'allowCall', label: t('允许 AI 调用存储过程 / 函数') }, { key: 'allowMaintain', label: t('允许 AI 维护操作') },
    { key: 'allowOther', label: t('允许 AI 执行无法归类的语句（不建议）') }, { key: 'confirmBeforeRun', label: t('允许的类别执行前仍需审批') }, { key: 'confirmNoWhere', label: t('无 WHERE 的 UPDATE / DELETE 必须审批') },
  ]
}
const FETCH_SIZES: readonly number[] = [50, 100, 200, 500, 1000, 2000, 5000]
/** The Standard-mode groups the workbench preset mounts, in catalog order; each is one checkbox bound to `presetCapabilities`. */
function capabilitySwitches(): readonly { readonly key: keyof PresetCapabilities; readonly label: string }[] {
  return [
    { key: 'shell', label: t('Shell（pwsh / bash）') }, { key: 'files', label: t('文件读写与搜索') }, { key: 'skills', label: t('Skills') },
    { key: 'web', label: t('联网搜索 / 抓取') }, { key: 'subagents', label: t('子代理与工作流') }, { key: 'planMode', label: t('Plan mode') },
    { key: 'compaction', label: t('上下文自动压缩') }, { key: 'automation', label: t('目标 / 后台任务 / 定时任务') },
    { key: 'agentContext', label: t('仓库指令（AGENTS.md 等）与时间上下文') }, { key: 'interaction', label: t('向用户提问与待办清单') },
    { key: 'extras', label: t('cordis 检查、present、文档工具与插件管理') },
  ]
}
/** The limits a workbench user most often needs; the full table below keeps every deployment limit editable. */
const COMMON_LIMITS: readonly string[] = ['query.statementTimeoutMs', 'query.runTimeoutMs']
/** "范围 100 毫秒–1 小时，默认 60 秒。" — every number in the readable form of its own unit. */
function rangeSentence(meta: LimitMeta, range: { readonly min: number; readonly max: number; readonly defaultValue: number }): string {
  return t('范围 {min}–{max}，默认 {defaultValue}。', {
    min: formatLimitValue(meta.unit, range.min), max: formatLimitValue(meta.unit, range.max), defaultValue: formatLimitValue(meta.unit, range.defaultValue),
  })
}
/** A real button that reads like the `.dc-header` section titles it used to be. */
const DISCLOSURE_STYLE: CSSProperties = {
  paddingLeft: 0, paddingTop: 10, cursor: 'pointer', border: 0, background: 'transparent',
  width: '100%', textAlign: 'left', fontFamily: 'inherit',
}

/** A number input that clamps to its range and commits on blur or Enter; an unchanged value commits nothing. */
function NumberInput(props: { readonly value: number; readonly min: number; readonly max: number; readonly onCommit: (value: number) => void; readonly testId: string; readonly dataAttribute?: string; readonly width?: number; readonly ariaLabel?: string }): ReactNode {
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
    <input type="number" className="dc-input" style={{ width: props.width ?? 120 }} value={text} min={props.min} max={props.max}
      aria-label={props.ariaLabel}
      {...{ [props.dataAttribute ?? 'data-dc-results-field']: props.testId }}
      onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit() } }} />
  )
}

function NumberField(props: { readonly label: string; readonly value: number; readonly min: number; readonly max: number; readonly onCommit: (value: number) => void; readonly testId: string }): ReactNode {
  return (
    <label style={ui.row}>
      <span className="dc-label" style={{ width: 142 }}>{props.label}</span>
      <NumberInput value={props.value} min={props.min} max={props.max} onCommit={props.onCommit} testId={props.testId} />
    </label>
  )
}

/** A non-numeric deployment setting text: commits on blur or Enter; Escape restores the current value. */
function SettingTextInput(props: { readonly value: string; readonly label: string; readonly disabled: boolean; readonly testId: string; readonly onCommit: (value: string) => void }): ReactNode {
  const [text, setText] = useState(props.value)
  useEffect(() => { setText(props.value) }, [props.value])
  const commit = (): void => { if (text !== props.value) props.onCommit(text) }
  return (
    <input type="text" className="dc-input" style={{ width: 150, maxWidth: '100%' }} maxLength={32} value={text} disabled={props.disabled}
      aria-label={props.label} data-dc-runtime-setting={props.testId}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') { event.preventDefault(); commit() }
        else if (event.key === 'Escape') { event.preventDefault(); setText(props.value) }
      }} />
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
    </div>
  )
}

export interface SettingsViewProps {
  readonly preferences: PreferencesStore
  /**
   * Diagnostics source for the "运行状态（诊断）" section. Pass the same object on every render (as
   * `createDatabaseApi` returns): a new identity restarts the poll. Omitted → section not rendered.
   */
  readonly api?: DiagnosticsApi & SettingsApi
}

/** Mounted by the workbench and by the standalone settings entry; both drive the same single preferences writer. */
export function SettingsView({ preferences, api }: SettingsViewProps): ReactNode {
  useUiLocaleRevision()
  const prefs = useStoreSelector(preferences.store, (state) => state.prefs)
  const policy = useStoreSelector(preferences.store, (state) => state.policy)
  const configError = useStoreSelector(preferences.store, (state) => state.configError)
  const saving = useStoreSelector(preferences.store, (state) => state.saving)
  const [confirmingClear, setConfirmingClear] = useState(false)
  const [limitsOpen, setLimitsOpen] = useState(false)
  const [historyError, setHistoryError] = useState<UiError>()
  // Open by default so the section is useful on arrival; collapsing it also stops the poll.
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(true)
  const diagnostics = useDiagnostics(api, diagnosticsOpen)
  const registry = useDriverRegistry(api)
  const clear = async (): Promise<void> => { setConfirmingClear(false); setHistoryError(undefined); try { await preferences.clearHistory() } catch (cause) { setHistoryError(toUiError(cause)) } }
  if (prefs === undefined || policy === undefined) return <section data-dc-settings="" className="dc-panel dc-muted" style={{ padding: 12 }}>{t('正在读取设置…')}</section>
  const runtime = prefs.runtime
  // The Host fills the defaults before handing a policy out; the guard only keeps an older Host answer renderable.
  const capabilities: PresetCapabilities = policy.presetCapabilities ?? PRESET_CAPABILITIES_DEFAULTS
  const limitRows = Object.entries(runtime.limits).filter(([key]) => runtime.ranges[key] !== undefined)
  const limitGroups = groupLimits(Object.fromEntries(limitRows))
  const settingValues = runtime.settings.values
  const settingKeys = Object.keys(settingValues).filter((key) => runtime.ranges[key] === undefined).sort((left, right) => {
    const a = LIMIT_KEYS.indexOf(left); const b = LIMIT_KEYS.indexOf(right)
    return (a < 0 ? Number.MAX_SAFE_INTEGER : a) - (b < 0 ? Number.MAX_SAFE_INTEGER : b)
  })
  const settingGroups: Array<{ readonly group: string; readonly label: string; readonly rows: string[] }> = []
  for (const key of settingKeys) {
    const meta = limitMeta(key)
    let group = settingGroups[settingGroups.length - 1]
    if (group === undefined || group.group !== meta.group) {
      group = { group: meta.group, label: limitGroupLabel(meta.group), rows: [] }
      settingGroups.push(group)
    }
    group.rows.push(key)
  }
  const saveLimit = (key: string, value: number): void => { void preferences.saveRuntimeLimits({ [key]: value }) }
  const saveSetting = (key: string, value: boolean | string): void => { void preferences.saveRuntimeLimits({ [key]: value }) }
  const resetLimits = (): void => {
    const patch: Record<string, number | boolean | string> = Object.fromEntries(Object.entries(runtime.ranges).map(([key, range]) => [key, range.defaultValue]))
    for (const key of settingKeys) {
      const fallback = RUNTIME_SETTING_DEFAULTS[key]
      if (fallback !== undefined) patch[key] = fallback
    }
    void preferences.saveRuntimeLimits(patch)
  }
  return (
    <section data-dc-settings="" className="dc-panel" style={{ padding: 12, maxWidth: 620, gap: 6, flex: 1, overflow: 'auto' }}>
      <h3 className="dc-title">{t('数据库 · AI 策略')}</h3>
      <p className="dc-muted" style={{ margin: 0 }}>{t('以下开关只限制 AI。你在工作台手动执行不受这些开关限制，但仍受连接只读设置和数据库账号权限约束。')}</p>
      <p className="dc-muted" style={{ margin: 0 }}>{t('策略存放在本机，修改后立即作用于下一次 AI 执行，不需要重载插件。')}{t('当前修订 {revision}。', { revision: policy.revision })}{saving ? ` · ${t('保存中…')}` : ''}</p>
      {policySwitches().map(({ key, label }) => (
        <label key={key} style={ui.row}>
          <input type="checkbox" checked={policy[key]} disabled={saving} onChange={(event) => { void preferences.savePolicy({ [key]: event.target.checked }) }} />
          <span>{label}</span>
        </label>
      ))}
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-preset="">{t('工作台预设能力')}</h4>
      <p className="dc-muted" style={{ margin: 0 }}>{t('控制 Database workbench 预设给 AI 对话挂载哪些 Standard 模式能力；DBA 人设与 db_* 工具始终开启。修改后对新对话立即生效，已打开的对话重新打开后生效，不需要重启。')}</p>
      {capabilitySwitches().map(({ key, label }) => (
        <label key={key} style={ui.row}>
          <input type="checkbox" checked={capabilities[key]} disabled={saving} data-dc-preset-capability={key}
            onChange={(event) => { void preferences.savePolicy({ presetCapabilities: { ...capabilities, [key]: event.target.checked } }) }} />
          <span>{label}</span>
        </label>
      ))}
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-workbench="">{t('工作台偏好')}</h4>
      <label style={ui.row}>
        <span className="dc-label" style={{ width: 142 }}>{t('界面语言')}</span>
        <select className="dc-input" style={{ width: 'auto' }} value={currentUiLocale()} data-dc-ui-language="" aria-label={t('界面语言')}
          onChange={(event) => setUiLocale(event.target.value === 'zh' ? 'zh' : 'en')}>
          <option value="zh">中文</option>
          <option value="en">English</option>
        </select>
      </label>
      <p className="dc-muted" style={{ margin: 0 }}>{t('语言设置与 DSH 共用：切换后整个 DSH 客户端都会使用该语言。')}</p>
      <p className="dc-muted" style={{ margin: 0 }}>{t('「格式化」的样式，存在本机的 DSH 工作区偏好中。')}</p>
      <label style={ui.row}>
        <span className="dc-label" style={{ width: 142 }}>{t('关键字大小写')}</span>
        <select className="dc-input" style={{ width: 'auto' }} value={prefs.preferences.format.keywordCase} data-dc-format-keyword-case=""
          onChange={(event) => { void preferences.savePatch({ format: { keywordCase: event.target.value as FormatPreferences['keywordCase'] } }) }}>
          {(['upper', 'lower', 'preserve'] as const).map((value) => <option key={value} value={value}>{value === 'upper' ? t('大写（SELECT）') : value === 'lower' ? t('小写（select）') : t('保持原样')}</option>)}
        </select>
      </label>
      <label style={ui.row}>
        <span className="dc-label" style={{ width: 142 }}>{t('缩进')}</span>
        <select className="dc-input" style={{ width: 'auto' }} value={String(prefs.preferences.format.indent)} data-dc-format-indent=""
          onChange={(event) => { void preferences.savePatch({ format: { indent: (event.target.value === 'tab' ? 'tab' : Number(event.target.value)) as FormatPreferences['indent'] } }) }}>
          {(['2', '4', 'tab'] as const).map((value) => <option key={value} value={value}>{value === 'tab' ? 'Tab' : t('{count} 空格', { count: value })}</option>)}
        </select>
      </label>
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-results="">{t('结果集')}</h4>
      <p className="dc-muted" style={{ margin: 0 }}>{t('每次取回的行数，以及单个结果最多保留多少行 / 多少 MB（先到为准）；所有结果合计受部署预算限制。「下一页」「查看全部」受此限制，后台导出不受限，大表请缩小查询范围或改用导出。')}</p>
      <label style={ui.row}>
        <span className="dc-label" style={{ width: 142 }}>{t('每次取回')}</span>
        <select className="dc-input" style={{ width: 'auto' }} value={String(prefs.preferences.results.fetchSize)} data-dc-results-fetch-size=""
          onChange={(event) => { void preferences.savePatch({ results: { fetchSize: Number(event.target.value) } }) }}>
          {!FETCH_SIZES.includes(prefs.preferences.results.fetchSize) && <option value={prefs.preferences.results.fetchSize}>{t('{count} 行', { count: prefs.preferences.results.fetchSize })}</option>}
          {FETCH_SIZES.map((value) => <option key={value} value={value}>{t('{count} 行', { count: value })}</option>)}
        </select>
      </label>
      <NumberField label={t('单结果行数上限')} value={prefs.preferences.results.maxRows} min={1000} max={1_000_000} testId="max-rows" onCommit={(value) => { void preferences.savePatch({ results: { maxRows: value } }) }} />
      <NumberField label={t('单结果大小上限（MB）')} value={prefs.preferences.results.maxMb} min={8} max={4096} testId="max-mb" onCommit={(value) => { void preferences.savePatch({ results: { maxMb: value } }) }} />
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-history="">{t('执行历史')}</h4>
      <p className="dc-muted" style={{ margin: 0 }}>{t('记录你在工作台手动运行的 SQL 原文（含语句里的字面量数据）到本机 DSH 的工作区存储，注意敏感信息；可关闭、可清空。AI 运行不记录。')}</p>
      <label style={ui.row}>
        <input type="checkbox" checked={prefs.preferences.historyEnabled} data-dc-history-enabled="" disabled={saving}
          onChange={(event) => { void preferences.savePatch({ historyEnabled: event.target.checked }) }} />
        <span>{t('记录我手动运行的 SQL')}</span>
      </label>
      <div><button type="button" className="dc-btn dc-btn-danger" onClick={() => setConfirmingClear(true)} data-dc-settings-history-clear="">{t('清空历史')}</button></div>
      <DriverRegistryPanel registry={registry} />
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-runtime="">{t('运行限制（部署配置）')}</h4>
      <p className="dc-muted" style={{ margin: 0 }}>{t('这些上限来自插件的部署配置，保存在 DSH profile 的 cordis.patch.yml；保存后在下一次操作边界生效，不打断已经开始的语句。工作台偏好只能在这个范围内调低。')}</p>
      {COMMON_LIMITS.map((key) => {
        const range = runtime.ranges[key]
        const value = runtime.limits[key]
        if (range === undefined || value === undefined) return null
        const meta = limitMeta(key)
        return (
          <div key={key} data-dc-runtime-common={key}>
            <NumberField label={t(meta.label)} value={value} min={range.min} max={range.max} onCommit={(next) => saveLimit(key, next)} testId={key} />
            <p className="dc-muted" style={{ margin: 0 }}>{t(meta.hint)}</p>
            <p className="dc-muted" style={{ margin: 0 }}>{rangeSentence(meta, range)}</p>
          </div>
        )
      })}
      <p className="dc-muted" style={{ margin: 0 }}>{t('默认单条语句 {statement}、整次运行 {run}；更长的查询需要先调大这两项。', {
        statement: COMMON_LIMITS[0] === undefined ? '' : formatLimitMs(runtime.ranges[COMMON_LIMITS[0]]?.defaultValue ?? 0),
        run: COMMON_LIMITS[1] === undefined ? '' : formatLimitMs(runtime.ranges[COMMON_LIMITS[1]]?.defaultValue ?? 0),
      })}{saving ? ` · ${t('保存中…')}` : ''}</p>
      <button type="button" className="dc-header" style={DISCLOSURE_STYLE} aria-expanded={limitsOpen} aria-controls="dc-runtime-config" onClick={() => setLimitsOpen((value) => !value)} data-dc-runtime-toggle="">{t('全部限制项（{count}）', { count: limitRows.length + settingKeys.length })} <span aria-hidden="true">{limitsOpen ? '▾' : '▸'}</span></button>
      {limitsOpen && <div id="dc-runtime-config">
        <p className="dc-muted" style={{ margin: 0 }}>{t('来源：{source}。修改后按回车或失焦保存。', { source: runtime.source })}</p>
        <table className="dc-table" data-dc-runtime-table=""><thead><tr><th className="dc-th">{t('限制项')}</th><th className="dc-th">{t('生效值')}</th><th className="dc-th">{t('最小')}</th><th className="dc-th">{t('最大')}</th><th className="dc-th">{t('默认')}</th></tr></thead><tbody>
          {limitGroups.map((group, index) => (
            <Fragment key={`${group.group}-${index}`}>
              <tr data-dc-runtime-group={group.group}><th className="dc-limit-group" colSpan={5} scope="colgroup">{t(group.label)}</th></tr>
              {group.rows.map(({ key, meta }) => {
                const range = runtime.ranges[key]
                const value = runtime.limits[key]
                if (range === undefined || value === undefined) return null
                return (
                  <tr key={key} data-dc-runtime-row={key}>
                    <td className="dc-td dc-limit-name">
                      <div data-dc-runtime-label="">{t(meta.label)}</div>
                      {meta.hint !== '' && <div className="dc-muted dc-limit-hint">{t(meta.hint)}</div>}
                      <div className="dc-mono dc-limit-key">{key}</div>
                    </td>
                    <td className="dc-td">
                      <NumberInput value={value} min={range.min} max={range.max} onCommit={(next) => saveLimit(key, next)} testId={key} dataAttribute="data-dc-runtime-input" width={110} ariaLabel={t(meta.label)} />
                      {meta.unit !== 'count' && <span className="dc-muted dc-limit-now">{formatLimitValue(meta.unit, value)}</span>}
                    </td>
                    <td className="dc-td">{formatLimitValue(meta.unit, range.min)}</td>
                    <td className="dc-td">{formatLimitValue(meta.unit, range.max)}</td>
                    <td className="dc-td">{formatLimitValue(meta.unit, range.defaultValue)}</td>
                  </tr>
                )
              })}
            </Fragment>
          ))}
          {settingGroups.map((group) => (
            <Fragment key={`settings-${group.group}`}>
              <tr data-dc-runtime-group={group.group}><th className="dc-limit-group" colSpan={5} scope="colgroup">{t(group.label)}</th></tr>
              {group.rows.map((key) => {
                const meta = limitMeta(key)
                const value = settingValues[key]
                if (value === undefined) return null
                return (
                  <tr key={key} data-dc-runtime-row={key} data-dc-runtime-setting-row={key}>
                    <td className="dc-td dc-limit-name">
                      <div data-dc-runtime-label="">{t(meta.label)}</div>
                      {meta.hint !== '' && <div className="dc-muted dc-limit-hint">{t(meta.hint)}</div>}
                      <div className="dc-mono dc-limit-key">{key}</div>
                    </td>
                    <td className="dc-td">
                      {typeof value === 'boolean'
                        ? (
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <input type="checkbox" checked={value} disabled={saving} aria-label={t(meta.label)}
                              data-dc-runtime-setting={key} onChange={(event) => saveSetting(key, event.target.checked)} />
                            <span className="dc-muted dc-limit-now">{formatLimitValue(meta.unit, value)}</span>
                          </label>
                        )
                        : (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <SettingTextInput value={value} label={t(meta.label)} disabled={saving} testId={key} onCommit={(next) => saveSetting(key, next)} />
                            <span className="dc-muted dc-limit-now">{formatLimitValue(meta.unit, value)}</span>
                          </span>
                        )}
                    </td>
                    <td className="dc-td dc-muted">—</td>
                    <td className="dc-td dc-muted">—</td>
                    <td className="dc-td dc-muted">—</td>
                  </tr>
                )
              })}
            </Fragment>
          ))}
        </tbody></table>
        <div><button type="button" className="dc-btn" onClick={resetLimits} disabled={saving} data-dc-runtime-reset="">{t('全部恢复默认')}</button></div>
      </div>}
      {configError !== undefined && <div className="dc-error" role="alert">{configError}</div>}
      {historyError !== undefined && <div data-dc-settings-history-error=""><span className="dc-muted">{t('清空历史失败：{error}', { error: '' })}</span><ErrorCard error={historyError} compact /></div>}
      {api !== undefined && (
        <>
          <button type="button" className="dc-header" style={DISCLOSURE_STYLE} aria-expanded={diagnosticsOpen} aria-controls="dc-diagnostics-section" onClick={() => setDiagnosticsOpen((value) => !value)} data-dc-diagnostics-toggle="">{t('运行状态（诊断）')} <span aria-hidden="true">{diagnosticsOpen ? '▾' : '▸'}</span></button>
          {diagnosticsOpen && <div id="dc-diagnostics-section"><DiagnosticsSection feed={diagnostics} /></div>}
        </>
      )}
      {confirmingClear && (
        <ConfirmDialog title={t('清空执行历史')} confirmLabel={t('清空历史')} cancelLabel={t('取消')} danger onConfirm={() => void clear()} onCancel={() => setConfirmingClear(false)}>
          <div>{t('删除全部手动执行历史？此操作不可撤销。审计日志不受影响。')}</div>
        </ConfirmDialog>
      )}
    </section>
  )
}
