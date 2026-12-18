/**
 * Settings section (design §9): the live AI policy as a self-drawn form over the Host method; never
 * bound to plugin Config. The note above the switches is the D3 contract with the user.
 */
import { useEffect, type ReactNode } from 'react'
import type { AiPolicySettings } from '../../shared/index.ts'
import { useStore, type Workbench } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { useWorkbench, WorkbenchProvider } from './context.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'

const SWITCHES: readonly (keyof AiPolicySettings)[] = [
  'allowInsert', 'allowUpdate', 'allowDelete', 'allowCreate', 'allowAlter', 'allowDrop', 'allowGrant', 'allowCall', 'allowMaintain', 'allowOther', 'confirmBeforeRun', 'confirmNoWhere',
]

export function SettingsSection(props: { readonly t: Translate }): ReactNode {
  const { t } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.settings)
  useEffect(() => { void workbench.settings.load() }, [workbench])
  if (state.phase === 'idle' || state.phase === 'loading') return <section style={ui.panel}>{t('settings.loading')}</section>
  if (state.phase === 'error' || state.policy === null) {
    return <section style={ui.panel}><div style={ui.error}>[{state.error?.code}] {state.error?.message}</div></section>
  }
  const policy = state.policy
  return (
    <section data-dc-settings="" style={{ ...ui.panel, padding: 12, maxWidth: 560, gap: 6 }}>
      <h3 style={{ margin: 0, fontSize: 15 }}>{t('settings.title')}</h3>
      <p style={{ ...ui.muted, margin: 0 }}>{t('settings.note')}</p>
      <p style={{ ...ui.muted, margin: 0 }}>{t('settings.hint')} {t('settings.revision', { revision: policy.revision })}{state.saving ? ` · ${t('settings.saving')}` : ''}</p>
      <p style={{ ...ui.muted, margin: 0 }}>{t('settings.aiHint')}</p>
      {SWITCHES.map((key) => (
        <label key={key} style={ui.row}>
          <input type="checkbox" checked={policy[key]} disabled={state.saving} onChange={(event) => { void workbench.settings.save({ [key]: event.target.checked }).catch(() => undefined) }} />
          <span>{t(`settings.switch.${key}`)}</span>
        </label>
      ))}
      {state.error !== null && <div style={ui.error}>[{state.error.code}] {state.error.message}</div>}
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
