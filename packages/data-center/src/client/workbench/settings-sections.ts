/**
 * The settings dialogs the workbench header opens, in header order. Shared by the workbench chunk
 * (the header buttons) and the `settings` chunk (the dialog host); it holds no state, because every
 * chunk bundles its own copy. Labels are Chinese source keys translated through `t()`.
 */
import { t } from '../i18n.ts'
import type { SettingsSection } from '../store/uiStore.ts'

export interface SettingsSectionDefinition {
  readonly id: SettingsSection
  /** Header button text. */
  readonly label: string
  /** Dialog title. */
  readonly title: string
}

export const SETTINGS_SECTIONS: readonly SettingsSectionDefinition[] = Object.freeze([
  { id: 'general', label: '常规', title: '常规设置' },
  { id: 'ai', label: 'AI 策略', title: 'AI 执行策略' },
  { id: 'drivers', label: '驱动', title: '驱动管理' },
  { id: 'advanced', label: '高级', title: '高级设置' },
  { id: 'diagnostics', label: '诊断', title: '运行状态' },
])

export function settingsSection(id: SettingsSection): SettingsSectionDefinition {
  const definition = SETTINGS_SECTIONS.find((section) => section.id === id)
  if (definition === undefined) throw new Error(`unknown settings section "${id}"`)
  return definition
}

export function settingsSectionLabel(id: SettingsSection): string { return t(settingsSection(id).label) }

export function settingsDialogTitle(id: SettingsSection): string { return t(settingsSection(id).title) }
