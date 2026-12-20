/**
 * Tab strip (M4 round 9, D34): the `tablist / tab / tabpanel` semantics of DSH's `SegmentedTabs`, as a
 * component for the three strips of the workbench (editor tabs, result tabs, a detail's sections):
 *   - only the selected tab is a tab stop (roving tabindex); ArrowLeft / ArrowRight wrap, Home / End jump,
 *     and keyboard selection moves focus with it (DSH's behaviour);
 *   - a closable tab carries a real close button outside the Tab order (`tabIndex=-1`, named
 *     "关闭 <title>") and answers Delete on the tab itself;
 *   - the panel is the caller's: `tabPanelProps(id)` gives it `role="tabpanel"` and the `aria-labelledby`
 *     that pairs it with its tab.
 * The markup stays the `dc-tab` classes of M4 round 1, so the hooks the verification lists rely on
 * (`data-dc-tab-kind`, `data-dc-result-kind`, `data-dc-section`) keep working through `extra`.
 */
import { useRef, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import { cx } from './styles.ts'
import { rovingIndex } from './keyboard.ts'

export interface TabItem {
  readonly id: string
  readonly label: ReactNode
  /** Shown after the label (a transaction dot, a truncation mark). */
  readonly badge?: ReactNode
  /** Accessible text for the close button; absent = the tab cannot be closed here. */
  readonly closeLabel?: string
  readonly title?: string
  readonly className?: string
  /** Spread onto the tab element (the `data-dc-*` hooks the verification lists look for). */
  readonly extra?: Readonly<Record<string, unknown>>
}

export const tabDomId = (id: string): string => `dc-tab-${id}`
export const panelDomId = (id: string): string => `dc-panel-${id}`

/** Props for the panel a tab owns: `role="tabpanel"`, labelled by its tab, scrollable when it overflows. */
export function tabPanelProps(id: string): { readonly id: string; readonly role: 'tabpanel'; readonly 'aria-labelledby': string; readonly tabIndex: 0 } {
  return { id: panelDomId(id), role: 'tabpanel', 'aria-labelledby': tabDomId(id), tabIndex: 0 }
}

export interface TabListProps {
  readonly tabs: readonly TabItem[]
  readonly activeId: string | undefined
  readonly onSelect: (id: string) => void
  readonly onClose?: (id: string) => void
  /** The list's accessible name ("编辑器标签", "结果", "表详情分区"). */
  readonly label: string
  readonly className?: string
  readonly style?: HTMLAttributes<HTMLElement>['style']
}

export function TabList(props: TabListProps): ReactNode {
  const { tabs, activeId, onSelect, onClose, label, className, style } = props
  const strip = useRef<HTMLDivElement>(null)
  const keydown = (event: KeyboardEvent<HTMLElement>, index: number): void => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.key === 'Delete' && onClose !== undefined) {
      const tab = tabs[index]
      if (tab?.closeLabel === undefined) return
      event.preventDefault()
      onClose(tab.id)
      return
    }
    const next = rovingIndex(event.key, index, tabs.length, { loop: true })
    if (next === null) return
    event.preventDefault()
    const target = strip.current?.querySelectorAll<HTMLElement>('[role="tab"]').item(next)
    target?.focus()
    const tab = tabs[next]
    if (tab !== undefined) onSelect(tab.id)
  }
  return (
    <div ref={strip} role="tablist" aria-label={label} className={className} style={style}>
      {tabs.map((tab, index) => {
        const selected = tab.id === activeId
        return (
          <div key={tab.id} id={tabDomId(tab.id)} role="tab" aria-selected={selected} aria-controls={panelDomId(tab.id)}
            tabIndex={selected ? 0 : -1} title={tab.title} data-dc-tab=""
            className={cx('dc-tab', selected && 'dc-tab-active', tab.className)}
            onMouseDown={(event) => { if (event.button === 0) onSelect(tab.id) }}
            onKeyDown={(event) => { keydown(event, index) }}
            {...tab.extra}>
            <span className="dc-tab-label">{tab.label}{tab.badge}</span>
            {tab.closeLabel !== undefined && onClose !== undefined && (
              <button type="button" className="dc-tab-close" tabIndex={-1} aria-label={tab.closeLabel}
                onMouseDown={(event) => { event.stopPropagation() }} onClick={(event) => { event.stopPropagation(); onClose(tab.id) }}>×</button>
            )}
          </div>
        )
      })}
    </div>
  )
}
