/**
 * 高级设置: the deployment limits (the plugin's cordis config, written to the DSH profile's
 * `cordis.patch.yml` and applied at the next operation boundary) in plain language — the two
 * limits people change most on top, the complete grouped table behind a disclosure, and the
 * reset to defaults. Non-numeric deployment settings (CSV export defaults) are rows of the same
 * table.
 */
import { Fragment, useState, type ReactNode } from 'react'
import { t } from '../../i18n.ts'
import { useStoreSelector } from '../../store/react.ts'
import type { PreferencesStore } from '../../store/preferencesStore.ts'
import { formatLimitMs, formatLimitValue, groupLimits, LIMIT_KEYS, limitGroupLabel, limitMeta, RUNTIME_SETTING_DEFAULTS, type LimitMeta } from '../limit-labels.ts'
import { NumberField, NumberInput, DISCLOSURE_STYLE, SettingTextInput } from './controls.tsx'

/** The limits a workbench user most often needs; the full table below keeps every deployment limit editable. */
const COMMON_LIMITS: readonly string[] = ['query.statementTimeoutMs', 'query.runTimeoutMs']

/** "范围 100 毫秒–1 小时，默认 60 秒。" — every number in the readable form of its own unit. */
function rangeSentence(meta: LimitMeta, range: { readonly min: number; readonly max: number; readonly defaultValue: number }): string {
  return t('范围 {min}–{max}，默认 {defaultValue}。', {
    min: formatLimitValue(meta.unit, range.min), max: formatLimitValue(meta.unit, range.max), defaultValue: formatLimitValue(meta.unit, range.defaultValue),
  })
}

export function AdvancedSettings({ preferences }: { readonly preferences: PreferencesStore }): ReactNode {
  const prefs = useStoreSelector(preferences.store, (state) => state.prefs)
  const configError = useStoreSelector(preferences.store, (state) => state.configError)
  const saving = useStoreSelector(preferences.store, (state) => state.saving)
  const [limitsOpen, setLimitsOpen] = useState(false)
  if (prefs === undefined) return <p className="dc-muted" style={{ margin: 0 }}>{t('正在读取设置…')}</p>
  const runtime = prefs.runtime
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
    <div data-dc-settings="advanced" className="dc-settings-body">
      <p className="dc-muted" style={{ margin: 0 }}>{t('这些上限来自插件的部署配置，保存在 DSH profile 的 cordis.patch.yml；保存后在下一次操作边界生效，不打断已经开始的语句。工作台偏好只能在这个范围内调低。')}{saving ? ` · ${t('保存中…')}` : ''}</p>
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
      })}</p>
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
    </div>
  )
}
