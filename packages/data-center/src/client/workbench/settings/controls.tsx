/**
 * Controls and layout pieces shared by the settings dialog sections (the `settings` lazy chunk):
 * the clamping number input that commits on blur / Enter, the deployment-setting text input, the
 * disclosure button and the titled block every section groups its rows in.
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { ui } from '../ui.tsx'

/** A real button that reads like a section title. */
export const DISCLOSURE_STYLE: CSSProperties = {
  paddingLeft: 0, paddingTop: 10, cursor: 'pointer', border: 0, background: 'transparent',
  width: '100%', textAlign: 'left', fontFamily: 'inherit',
}

/** A number input that clamps to its range and commits on blur or Enter; an unchanged value commits nothing. */
export function NumberInput(props: { readonly value: number; readonly min: number; readonly max: number; readonly onCommit: (value: number) => void; readonly testId: string; readonly dataAttribute?: string; readonly width?: number; readonly ariaLabel?: string }): ReactNode {
  const [text, setText] = useState(String(props.value))
  useEffect(() => { setText(String(props.value)) }, [props.value])
  const commit = (): void => {
    const parsed = Number(text)
    if (!Number.isFinite(parsed)) { setText(String(props.value)); return }
    const clamped = Math.min(props.max, Math.max(props.min, Math.trunc(parsed)))
    setText(String(clamped))
    if (clamped !== props.value) props.onCommit(clamped)
  }
  return (
    <input type="number" className="dc-input" style={{ width: props.width ?? 120 }} value={text} min={props.min} max={props.max}
      aria-label={props.ariaLabel}
      {...{ [props.dataAttribute ?? 'data-dc-results-field']: props.testId }}
      onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit() } }} />
  )
}

export function NumberField(props: { readonly label: string; readonly value: number; readonly min: number; readonly max: number; readonly onCommit: (value: number) => void; readonly testId: string }): ReactNode {
  return (
    <label style={ui.row}>
      <span className="dc-label" style={{ width: 142 }}>{props.label}</span>
      <NumberInput value={props.value} min={props.min} max={props.max} onCommit={props.onCommit} testId={props.testId} />
    </label>
  )
}

/** A non-numeric deployment setting text: commits on blur or Enter; Escape restores the current value. */
export function SettingTextInput(props: { readonly value: string; readonly label: string; readonly disabled: boolean; readonly testId: string; readonly onCommit: (value: string) => void }): ReactNode {
  const [text, setText] = useState(props.value)
  useEffect(() => { setText(props.value) }, [props.value])
  const commit = (): void => { if (text !== props.value) props.onCommit(text) }
  return (
    <input type="text" className="dc-input" style={{ width: 150, maxWidth: '100%' }} maxLength={32} value={text} disabled={props.disabled}
      aria-label={props.label} data-dc-runtime-setting={props.testId}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') { event.preventDefault(); commit() }
        else if (event.key === 'Escape') { event.preventDefault(); setText(props.value) }
      }} />
  )
}

/** One titled block of a settings dialog: the heading, an optional note, then the rows. */
export function SettingsGroup(props: { readonly title: string; readonly note?: string; readonly children: ReactNode; readonly testId?: string }): ReactNode {
  return (
    <section className="dc-settings-group" data-dc-settings-group={props.testId}>
      <h4 className="dc-header" style={{ paddingLeft: 0, paddingTop: 8 }}>{props.title}</h4>
      {props.note !== undefined && <p className="dc-muted" style={{ margin: 0 }}>{props.note}</p>}
      {props.children}
    </section>
  )
}
