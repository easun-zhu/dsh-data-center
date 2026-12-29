/** Maximum editor tabs rendered in the strip before the rest move into the overflow menu. */
export const MAX_VISIBLE_EDITOR_TABS = 8

export interface EditorTabSplit<T> {
  readonly visible: readonly T[]
  readonly hidden: readonly T[]
}

/**
 * Picks at most `maxVisible` tabs while keeping the active tab visible. When the active tab would
 * fall past the cap it takes the last visible slot, and the displaced tab joins the hidden list.
 */
export function splitEditorTabs<T extends { readonly id: string }>(
  tabs: readonly T[],
  activeId: string | undefined,
  maxVisible = MAX_VISIBLE_EDITOR_TABS,
): EditorTabSplit<T> {
  if (!Number.isInteger(maxVisible) || maxVisible < 1) throw new RangeError('maxVisible must be a positive integer')
  if (tabs.length <= maxVisible) return { visible: tabs, hidden: [] }
  const activeIndex = tabs.findIndex((tab) => tab.id === activeId)
  if (activeIndex === -1 || activeIndex < maxVisible) {
    return { visible: tabs.slice(0, maxVisible), hidden: tabs.slice(maxVisible) }
  }
  return {
    visible: [...tabs.slice(0, maxVisible - 1), tabs[activeIndex]!],
    hidden: tabs.filter((_, index) => index >= maxVisible - 1 && index !== activeIndex),
  }
}
