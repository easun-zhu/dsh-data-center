/**
 * The `settings` lazy chunk: the dialog host the workbench mounts and the five sections its header
 * opens (常规 · AI 策略 · 驱动 · 高级 · 诊断). One `Modal` at a time, chosen by `uiStore.settings`;
 * closing goes back through the store so the header's active button follows.
 *
 * Like the Workbench chunk, this bundle carries its own copy of `i18n.ts`: the host installs the
 * shell's bound translator into that copy before the first render (`installLocale`), so an English
 * UI never falls back to the bundled Chinese here and a language switch re-renders the open dialog.
 * Nothing in this chunk calls the generated API client directly (architecture rule R16): the
 * driver registry and the diagnostics poller are the two headless controllers allowed to.
 */
import type { ReactNode } from 'react'
import { installLocale, type BoundTranslator, type LocaleLike } from '../../i18n.ts'
import { useUiLocaleRevision } from '../../i18n-react.ts'
import { useStoreSelector } from '../../store/react.ts'
import type { PreferencesStore } from '../../store/preferencesStore.ts'
import type { SettingsSection, UiStore } from '../../store/uiStore.ts'
import type { DiagnosticsApi } from '../diagnostics.ts'
import type { SettingsApi } from '../driver-registry.ts'
import { settingsDialogTitle } from '../settings-sections.ts'
import { Modal } from '../ui.tsx'
import { AdvancedSettings } from './AdvancedSettings.tsx'
import { AiPolicySettings } from './AiPolicySettings.tsx'
import { DiagnosticsSettings } from './DiagnosticsSettings.tsx'
import { DriverSettings } from './DriverSettings.tsx'
import { GeneralSettings } from './GeneralSettings.tsx'

/** The shell's bound locale, by structure (the chunk must not import Workbench.tsx for `ShellLocale`). */
export interface SettingsLocale {
  readonly translator: BoundTranslator
  readonly service: LocaleLike | undefined
}

export interface SettingsDialogsProps {
  readonly ui: UiStore
  readonly preferences: PreferencesStore
  /** Omitted only without a shell (tests); the bundled Chinese fallback is then used. */
  readonly locale: SettingsLocale | undefined
  /** The full API client in production: the registry and diagnostics sections read it. */
  readonly api: (SettingsApi & DiagnosticsApi) | undefined
}

/** Card widths: text-and-switches dialogs stay compact; the table dialogs get room (驱动 lists the JDBC table too). */
const WIDTHS: Readonly<Record<SettingsSection, number>> = { general: 560, ai: 560, drivers: 820, advanced: 760, diagnostics: 760 }

export function SettingsDialogs(props: SettingsDialogsProps): ReactNode {
  // Bind this chunk's translator before the first render (the same contract as the Workbench chunk).
  if (props.locale !== undefined) installLocale(props.locale.translator, props.locale.service)
  useUiLocaleRevision()
  const section = useStoreSelector(props.ui.store, (state) => state.settings)
  if (section === undefined) return null
  const close = (): void => props.ui.closeSettings()
  const body: ReactNode = section === 'general' ? <GeneralSettings preferences={props.preferences} />
    : section === 'ai' ? <AiPolicySettings preferences={props.preferences} />
    : section === 'drivers' ? <DriverSettings api={props.api} />
    : section === 'advanced' ? <AdvancedSettings preferences={props.preferences} />
    : <DiagnosticsSettings api={props.api} />
  return (
    <Modal title={settingsDialogTitle(section)} onClose={close} width={WIDTHS[section]} testId={`settings-${section}`}>
      <div data-dc-settings-section={section}>{body}</div>
    </Modal>
  )
}
