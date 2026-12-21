/**
 * Workbench styles. The original 0.2 stylesheet is the visual source of truth again; only a small
 * additive block below covers the textarea editor and v2-only widgets that did not exist before.
 */
import legacy from './legacy.css'
import extra from './legacy-extra.css'

export const WORKBENCH_STYLE_ID = 'dsh-data-center-v2-styles'
export const WORKBENCH_STYLES = `${legacy}\n${extra}`
