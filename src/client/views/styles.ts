/**
 * Layout-only inline styles. The look of the workbench (colours, font sizes, radii, hover, focus, elevation)
 * lives in `styles.css` as `dc-` classes since M4 round 1 (D24): a style attribute cannot express `:hover`
 * or `:focus-visible`, and DSH's font-size roles have to be read from the theme on every element. Spread
 * `ui.*` for geometry (flex, gap, scroll); add a class for appearance. scripts/check-manifest.mjs refuses
 * literal colours, pixel font sizes and hard-coded radii under src/client.
 */
import type { CSSProperties } from 'react'

export const ui = {
  /** A scrollable body inside a flex column. */
  scroll: { overflow: 'auto', minHeight: 0, flex: 1 } as CSSProperties,
  row: { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' } as CSSProperties,
  /** `*` after a required field's label. */
  required: { color: 'var(--dsw-alias-state-error-primary)' } as CSSProperties,
  /** An inline error, aligned under the control it belongs to (label width + row gap). */
  fieldError: { paddingLeft: 80 } as CSSProperties,
  border: { borderRight: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' } as CSSProperties,
}

/** Class-name joiner: `cx('dc-btn', active && 'dc-tab-active')`. */
export function cx(...names: readonly (string | false | undefined | null)[]): string {
  return names.filter((name) => typeof name === 'string' && name !== '').join(' ')
}
