/**
 * Workbench styles: the 0.2 stylesheet is the visual source of truth, plus a small additive block for
 * v2-only widgets (diagnostics, tasks, result tabs, editor chrome).
 */
import legacy from './workbench.css'
import extra from './workbench-extra.css'

export const WORKBENCH_STYLE_ID = 'dsh-data-center-v2-styles'
export const WORKBENCH_STYLES = `${legacy}\n${extra}`
