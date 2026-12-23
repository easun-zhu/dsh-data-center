import type { FeatureDefinition } from '@dsh-data-center/driver-sdk/runtime'

/**
 * A `limits.mode` constraint: a present limits object must name one of the modes; when `required`
 * is set the limits must be present too.
 */
export function modeLimit(modes: readonly string[], feature: string, required = false): NonNullable<FeatureDefinition['validateLimits']> {
  return (limits) => {
    if (limits === undefined) return required ? `${feature} needs limits.mode` : undefined
    const mode = limits !== null && typeof limits === 'object' && !Array.isArray(limits) ? (limits as { mode?: unknown }).mode : undefined
    return typeof mode === 'string' && modes.includes(mode) ? undefined : `${feature} limits.mode must be one of ${modes.join(', ')}`
  }
}
