/** Shared inline styles over `--dsw-alias-*` tokens only (design §4); M4 moves these to CSS modules. */
import type { CSSProperties } from 'react'

export const ui = {
  panel: { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden', color: 'var(--dsw-alias-label-primary)', fontSize: 13 } as CSSProperties,
  border: { borderRight: '1px solid var(--dsw-alias-border-l3)' } as CSSProperties,
  header: { padding: '8px 10px', fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', display: 'flex', alignItems: 'center', gap: 8, flex: 'none' } as CSSProperties,
  button: { font: 'inherit', padding: '4px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l3)', background: 'var(--dsw-alias-bg-base)', color: 'inherit', cursor: 'pointer' } as CSSProperties,
  buttonPrimary: { font: 'inherit', padding: '4px 10px', borderRadius: 6, border: '1px solid transparent', background: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-label-on-color)', cursor: 'pointer' } as CSSProperties,
  buttonDanger: { font: 'inherit', padding: '2px 8px', borderRadius: 6, border: '1px solid transparent', background: 'transparent', color: 'var(--dsw-alias-state-error-primary)', cursor: 'pointer' } as CSSProperties,
  /** Filled destructive action (the "delete" of a confirmation). */
  buttonDangerSolid: { font: 'inherit', padding: '4px 10px', borderRadius: 6, border: '1px solid transparent', background: 'var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-label-on-color)', cursor: 'pointer' } as CSSProperties,
  buttonGhost: { font: 'inherit', padding: '2px 6px', borderRadius: 6, border: '1px solid transparent', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' } as CSSProperties,
  buttonDisabled: { opacity: 0.5, cursor: 'default' } as CSSProperties,
  input: { font: 'inherit', padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l3)', background: 'var(--dsw-alias-bg-base)', color: 'inherit', minWidth: 0, width: '100%', boxSizing: 'border-box' } as CSSProperties,
  row: { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0' } as CSSProperties,
  label: { width: 72, flex: 'none', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } as CSSProperties,
  /** `*` after a required field's label. */
  required: { color: 'var(--dsw-alias-state-error-primary)' } as CSSProperties,
  /** An inline error, aligned under the control it belongs to (label width + row gap). */
  fieldError: { paddingLeft: 80 } as CSSProperties,
  muted: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 } as CSSProperties,
  error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 } as CSSProperties,
  ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 12 } as CSSProperties,
  scroll: { overflow: 'auto', minHeight: 0, flex: 1 } as CSSProperties,
  monospace: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' } as CSSProperties,
}
