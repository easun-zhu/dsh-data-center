/**
 * 常规设置: interface language, SQL formatter style, result-set defaults and the manual-run
 * history. Preferences write straight through the shared preferences store (the Host persists them
 * in the workspace); the language switch goes through DSH's locale service, like the shell does.
 */
import { useState, type ReactNode } from 'react'
import type { FormatPreferences, ResultFieldAlignment, ResultGridStyle } from '../../../shared/types.ts'
import { currentUiLocale, setUiLocale, t } from '../../i18n.ts'
import { toUiError, type UiError } from '../../api.ts'
import { useStoreSelector } from '../../store/react.ts'
import type { PreferencesStore } from '../../store/preferencesStore.ts'
import { ErrorCard } from '../ErrorCard.tsx'
import { ConfirmDialog } from '../ui.tsx'
import { NumberField, SettingsGroup } from './controls.tsx'

const FETCH_SIZES: readonly number[] = [50, 100, 200, 500, 1000, 2000, 5000]
const RESULT_GRID_STYLES: readonly ResultGridStyle[] = ['grid', 'clean', 'compact']
const RESULT_FIELD_ALIGNMENTS: readonly ResultFieldAlignment[] = ['left', 'center', 'right']
const resultGridStyleLabel = (style: ResultGridStyle): string => {
  switch (style) {
    case 'grid': return t('网格边框')
    case 'clean': return t('简洁横线')
    case 'compact': return t('紧凑网格')
  }
}
const resultFieldAlignmentLabel = (alignment: ResultFieldAlignment): string => {
  switch (alignment) {
    case 'left': return t('居左')
    case 'center': return t('居中')
    case 'right': return t('居右')
  }
}

export function GeneralSettings({ preferences }: { readonly preferences: PreferencesStore }): ReactNode {
  const prefs = useStoreSelector(preferences.store, (state) => state.prefs)
  const saving = useStoreSelector(preferences.store, (state) => state.saving)
  const [confirmingClear, setConfirmingClear] = useState(false)
  const [historyError, setHistoryError] = useState<UiError>()
  const clear = async (): Promise<void> => { setConfirmingClear(false); setHistoryError(undefined); try { await preferences.clearHistory() } catch (cause) { setHistoryError(toUiError(cause)) } }
  if (prefs === undefined) return <p className="dc-muted" style={{ margin: 0 }}>{t('正在读取设置…')}</p>
  return (
    <div data-dc-settings="general" className="dc-settings-body">
      <SettingsGroup title={t('工作台偏好')} testId="workbench">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
          <span className="dc-label" style={{ width: 142 }}>{t('界面语言')}</span>
          <select className="dc-input" style={{ width: 'auto' }} value={currentUiLocale()} data-dc-ui-language="" aria-label={t('界面语言')}
            onChange={(event) => setUiLocale(event.target.value === 'zh' ? 'zh' : 'en')}>
            <option value="zh">中文</option>
            <option value="en">English</option>
          </select>
        </label>
        <p className="dc-muted" style={{ margin: 0 }}>{t('语言设置与 DSH 共用：切换后整个 DSH 客户端都会使用该语言。')}</p>
        <p className="dc-muted" style={{ margin: 0 }}>{t('「格式化」的样式，存在本机的 DSH 工作区偏好中。')}</p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
          <span className="dc-label" style={{ width: 142 }}>{t('关键字大小写')}</span>
          <select className="dc-input" style={{ width: 'auto' }} value={prefs.preferences.format.keywordCase} data-dc-format-keyword-case=""
            onChange={(event) => { void preferences.savePatch({ format: { keywordCase: event.target.value as FormatPreferences['keywordCase'] } }) }}>
            {(['upper', 'lower', 'preserve'] as const).map((value) => <option key={value} value={value}>{value === 'upper' ? t('大写（SELECT）') : value === 'lower' ? t('小写（select）') : t('保持原样')}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
          <span className="dc-label" style={{ width: 142 }}>{t('缩进')}</span>
          <select className="dc-input" style={{ width: 'auto' }} value={String(prefs.preferences.format.indent)} data-dc-format-indent=""
            onChange={(event) => { void preferences.savePatch({ format: { indent: (event.target.value === 'tab' ? 'tab' : Number(event.target.value)) as FormatPreferences['indent'] } }) }}>
            {(['2', '4', 'tab'] as const).map((value) => <option key={value} value={value}>{value === 'tab' ? 'Tab' : t('{count} 空格', { count: value })}</option>)}
          </select>
        </label>
      </SettingsGroup>
      <SettingsGroup title={t('结果集')} note={t('每次取回的行数，以及单个结果最多保留多少行 / 多少 MB（先到为准）；所有结果合计受部署预算限制。「下一页」「查看全部」受此限制，后台导出不受限，大表请缩小查询范围或改用导出。')} testId="results">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
          <span className="dc-label" style={{ width: 142 }}>{t('结果集样式')}</span>
          <select className="dc-input" style={{ width: 'auto' }} value={prefs.preferences.results.gridStyle} data-dc-results-grid-style="" aria-label={t('结果集样式')}
            onChange={(event) => { void preferences.savePatch({ results: { gridStyle: event.target.value as ResultGridStyle } }) }}>
            {RESULT_GRID_STYLES.map((style) => <option key={style} value={style}>{resultGridStyleLabel(style)}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
          <span className="dc-label" style={{ width: 142 }}>{t('字段对齐')}</span>
          <select className="dc-input" style={{ width: 'auto' }} value={prefs.preferences.results.fieldAlignment} data-dc-results-field-alignment="" aria-label={t('字段对齐')}
            onChange={(event) => { void preferences.savePatch({ results: { fieldAlignment: event.target.value as ResultFieldAlignment } }) }}>
            {RESULT_FIELD_ALIGNMENTS.map((alignment) => <option key={alignment} value={alignment}>{resultFieldAlignmentLabel(alignment)}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
          <span className="dc-label" style={{ width: 142 }}>{t('行底色')}</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={prefs.preferences.results.zebraStripes} data-dc-results-zebra-stripes=""
              onChange={(event) => { void preferences.savePatch({ results: { zebraStripes: event.target.checked } }) }} />
            <span>{t('斑马纹（可与任意样式叠加）')}</span>
          </span>
        </label>
        <p className="dc-muted" style={{ margin: 0 }}>{t('控制结果集字段对齐、单元格边框和行高；斑马纹独立生效，可叠加到任意样式。只影响显示，不会重新查询数据库。')}</p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
          <span className="dc-label" style={{ width: 142 }}>{t('每次取回')}</span>
          <select className="dc-input" style={{ width: 'auto' }} value={String(prefs.preferences.results.fetchSize)} data-dc-results-fetch-size=""
            onChange={(event) => { void preferences.savePatch({ results: { fetchSize: Number(event.target.value) } }) }}>
            {!FETCH_SIZES.includes(prefs.preferences.results.fetchSize) && <option value={prefs.preferences.results.fetchSize}>{t('{count} 行', { count: prefs.preferences.results.fetchSize })}</option>}
            {FETCH_SIZES.map((value) => <option key={value} value={value}>{t('{count} 行', { count: value })}</option>)}
          </select>
        </label>
        <NumberField label={t('单结果行数上限')} value={prefs.preferences.results.maxRows} min={1000} max={1_000_000} testId="max-rows" onCommit={(value) => { void preferences.savePatch({ results: { maxRows: value } }) }} />
        <NumberField label={t('单结果大小上限（MB）')} value={prefs.preferences.results.maxMb} min={8} max={4096} testId="max-mb" onCommit={(value) => { void preferences.savePatch({ results: { maxMb: value } }) }} />
      </SettingsGroup>
      <SettingsGroup title={t('执行历史')} note={t('记录你在工作台手动运行的 SQL 原文（含语句里的字面量数据）到本机 DSH 的工作区存储，注意敏感信息；可关闭、可清空。AI 运行不记录。')} testId="history">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' }}>
          <input type="checkbox" checked={prefs.preferences.historyEnabled} data-dc-history-enabled="" disabled={saving}
            onChange={(event) => { void preferences.savePatch({ historyEnabled: event.target.checked }) }} />
          <span>{t('记录我手动运行的 SQL')}</span>
        </label>
        <div><button type="button" className="dc-btn dc-btn-danger" onClick={() => setConfirmingClear(true)} data-dc-settings-history-clear="">{t('清空历史')}</button></div>
      </SettingsGroup>
      {historyError !== undefined && <div data-dc-settings-history-error=""><span className="dc-muted">{t('清空历史失败：{error}', { error: '' })}</span><ErrorCard error={historyError} compact /></div>}
      {confirmingClear && (
        <ConfirmDialog title={t('清空执行历史')} confirmLabel={t('清空历史')} cancelLabel={t('取消')} danger onConfirm={() => void clear()} onCancel={() => setConfirmingClear(false)}>
          <div>{t('删除全部手动执行历史？此操作不可撤销。审计日志不受影响。')}</div>
        </ConfirmDialog>
      )}
    </div>
  )
}
