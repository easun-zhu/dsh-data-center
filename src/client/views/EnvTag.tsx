/**
 * The environment label of a connection (M4 round 5, D27): one pill, shown wherever a connection is
 * named — list row, toolbar, AI panel, tool card. The tint is one of five semantic state tokens, so it
 * follows DSH's light / dark theme; a connection without a label renders nothing (`null`), which is
 * why every caller can just place `<EnvTag>` inline.
 */
import type { ReactNode } from 'react'
import type { ConnectionColor } from '../../shared/index.ts'
import { cx } from './styles.ts'

export interface EnvTagProps {
  readonly environment: string
  readonly color: ConnectionColor
  /** `bar` renders the 3 px stripe instead of the pill (list rows). */
  readonly variant?: 'pill' | 'bar'
}

/** The style-sheet class of a tint (`dc-env-<color>`); `neutral` is the un-tinted base class. */
export function envClass(color: ConnectionColor, variant: 'pill' | 'bar' = 'pill'): string {
  const base = variant === 'bar' ? 'dc-env-bar' : 'dc-env'
  return cx(base, color === 'neutral' ? '' : `${base}-${color}`)
}

export function EnvTag(props: EnvTagProps): ReactNode {
  const { environment, color, variant = 'pill' } = props
  if (environment === '') return null
  return (
    <span className={envClass(color, variant)} data-dc-env={environment} data-dc-env-color={color} title={environment}>
      {variant === 'pill' ? environment : ''}
    </span>
  )
}
