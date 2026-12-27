/**
 * The workbench header row: the settings entries, right-aligned. On macOS desktop the row sits in
 * the window's top strip (`--dsh-frame-top-clearance`, 48px) and marks itself `data-window-drag`,
 * so its blank part drags the window while the controls stay clickable — DSH's layout contract for
 * chrome rows (dsh-client-ui-layout, "窗口 chrome 座"). While the sidebar is collapsed the root
 * `shell.leading` seat takes the strip's left and `--dsh-frame-leading-clearance` says how much to
 * keep free. Windows reserves the caption above the columns itself, so the row is only its own
 * height there; a plain browser document publishes neither variable. The old unconditional top
 * padding of the page was a second, empty caption row on Windows.
 *
 * A press opens the section's dialog (`uiStore.settings`); pressing the entry of the open dialog
 * closes it, so the active button works as a toggle.
 */
import type { ReactNode } from 'react'
import { t } from '../i18n.ts'
import { useUiLocaleRevision } from '../i18n-react.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { SETTINGS_SECTIONS, settingsSectionLabel } from './settings-sections.ts'
import { cx } from './ui.tsx'

export function WorkbenchHeader(): ReactNode {
  // The entry labels follow a language switch on their own, without waiting for the parent to re-render.
  useUiLocaleRevision()
  const { stores } = useWorkbench()
  const open = useStoreSelector(stores.ui.store, (state) => state.settings)
  const toggle = (section: typeof open): void => {
    if (section === undefined) return
    if (open === section) stores.ui.closeSettings()
    else stores.ui.openSettings(section)
  }
  return (
    <div className="dc-wb-head" data-window-drag="" data-dc-wb-head="" role="toolbar" aria-label={t('设置')}>
      {SETTINGS_SECTIONS.map((section) => (
        <button key={section.id} type="button" className={cx('dc-btn', 'dc-btn-ghost', 'dc-wb-head-btn', open === section.id && 'dc-wb-head-btn-active')}
          aria-haspopup="dialog" aria-pressed={open === section.id} title={settingsSectionLabel(section.id)}
          data-dc-settings-open={section.id} onClick={() => toggle(section.id)}>
          {settingsSectionLabel(section.id)}
        </button>
      ))}
    </div>
  )
}
