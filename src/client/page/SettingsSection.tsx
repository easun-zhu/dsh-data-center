/**
 * Settings section (design §9): the live AI policy as a self-drawn form over the Host method; never
 * bound to plugin Config. The note above the switches is the D3 contract with the user.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { AiPolicySettings, FormatPreferences } from '../../shared/index.ts'
import { errorText, useStore, type Workbench } from '../stores/index.ts'
import { ConfirmDialog, ui, type Translate } from '../views/index.ts'
import { useWorkbench, WorkbenchProvider } from './context.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'

const SWITCHES: readonly (keyof AiPolicySettings)[] = [
  'allowInsert', 'allowUpdate', 'allowDelete', 'allowCreate', 'allowAlter', 'allowDrop', 'allowGrant', 'allowCall', 'allowMaintain', 'allowOther', 'confirmBeforeRun', 'confirmNoWhere',
]

export function SettingsSection(props: { readonly t: Translate }): ReactNode {
  const { t } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.settings)
  const preferences = useStore(workbench.preferences)
  const historyStore = workbench.history
  const history = useStore(historyStore)
  const [confirmingClear, setConfirmingClear] = useState(false)
  useEffect(() => { void workbench.settings.load(); void historyStore.load(null) }, [workbench, historyStore])
  if (state.phase === 'idle' || state.phase === 'loading') return <section className="dc-panel">{t('settings.loading')}</section>
  if (state.phase === 'error' || state.policy === null) {
    return <section className="dc-panel"><div className="dc-error">[{state.error?.code}] {state.error?.message}</div></section>
  }
  const policy = state.policy
  return (
    <section data-dc-settings="" className="dc-panel" style={{ padding: 12, maxWidth: 560, gap: 6 }}>
      <h3 className="dc-title">{t('settings.title')}</h3>
      <p className="dc-muted" style={{ margin: 0 }}>{t('settings.note')}</p>
      <p className="dc-muted" style={{ margin: 0 }}>{t('settings.hint')} {t('settings.revision', { revision: policy.revision })}{state.saving ? ` · ${t('settings.saving')}` : ''}</p>
      <p className="dc-muted" style={{ margin: 0 }}>{t('settings.aiHint')}</p>
      {SWITCHES.map((key) => (
        <label key={key} style={ui.row}>
          <input type="checkbox" checked={policy[key]} disabled={state.saving} onChange={(event) => { void workbench.settings.save({ [key]: event.target.checked }).catch(() => undefined) }} />
          <span>{t(`settings.switch.${key}`)}</span>
        </label>
      ))}
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-workbench="">{t('settings.workbench')}</h4>
      <p className="dc-muted" style={{ margin: 0 }}>{t('settings.format.note')}</p>
      <label style={ui.row}>
        <span className="dc-label">{t('settings.format.keywordCase')}</span>
        <select className="dc-input" style={{ width: 'auto' }} value={preferences.format.keywordCase} data-dc-format-keyword-case=""
          onChange={(event) => { void workbench.preferences.saveFormat({ keywordCase: event.target.value as FormatPreferences['keywordCase'] }) }}>
          {(['upper', 'lower', 'preserve'] as const).map((value) => <option key={value} value={value}>{t(`settings.format.keywordCase.${value}`)}</option>)}
        </select>
      </label>
      <label style={ui.row}>
        <span className="dc-label">{t('settings.format.indent')}</span>
        <select className="dc-input" style={{ width: 'auto' }} value={String(preferences.format.indent)} data-dc-format-indent=""
          onChange={(event) => { void workbench.preferences.saveFormat({ indent: (event.target.value === 'tab' ? 'tab' : Number(event.target.value)) as FormatPreferences['indent'] }) }}>
          {(['2', '4', 'tab'] as const).map((value) => <option key={value} value={value}>{t(`settings.format.indent.${value}`)}</option>)}
        </select>
      </label>
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 10 }} data-dc-settings-history="">{t('settings.history')}</h4>
      <p className="dc-muted" style={{ margin: 0 }}>{t('settings.history.note')}</p>
      <label style={ui.row}>
        <input type="checkbox" checked={history.options?.enabled ?? true} data-dc-history-enabled="" disabled={history.options === null}
          onChange={(event) => { void historyStore.setEnabled(event.target.checked) }} />
        <span>{t('settings.history.record')}</span>
      </label>
      <div><button type="button" className="dc-btn dc-btn-danger" onClick={() => setConfirmingClear(true)} data-dc-settings-history-clear="">{t('history.clear')}</button></div>
      {confirmingClear && (
        <ConfirmDialog title={t('history.clearTitle')} confirmLabel={t('history.clear')} cancelLabel={t('connections.cancel')} danger
          onConfirm={() => { setConfirmingClear(false); void historyStore.clear() }} onCancel={() => setConfirmingClear(false)}>
          <div>{t('history.clearBody', { n: history.entries.length })}</div>
        </ConfirmDialog>
      )}
      {state.error !== null && <div className="dc-error" role="alert">[{state.error.code}] {state.error.message}</div>}
      {history.error !== null && <div className="dc-error" role="alert" data-dc-history-error="">{errorText(history.error)}</div>}
    </section>
  )
}

/**
 * The settings slot has no page above it, so the entry provides the workbench context and its own error
 * boundary (every slot entry carries one: a throw inside an entry unmounts the whole application root).
 */
export function SettingsSectionEntry(props: { readonly t: Translate; readonly workbench: () => Workbench | undefined; readonly report: (message: string) => void }): ReactNode {
  const workbench = props.workbench()
  if (workbench === undefined) return null
  return (
    <ErrorBoundary t={props.t} report={props.report}>
      <WorkbenchProvider workbench={workbench}><SettingsSection t={props.t} /></WorkbenchProvider>
    </ErrorBoundary>
  )
}
