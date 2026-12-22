/**
 * Feature-state tables derived from the manifest, so a probe can never forget a declared feature
 * and every driver reports the same shape for the same declaration.
 */
import type { DeclaredFeature, FeatureState, LocalizedText, ProductManifest } from './wire.ts'

/** The state a declaration implies without any server contact. */
export function declaredFeatureState(declared: DeclaredFeature): FeatureState {
  if (!declared.available) return { state: 'unavailable', reason: 'unsupported' }
  return declared.limits === undefined ? { state: 'supported' } : { state: 'supported', limits: declared.limits }
}

export interface DeriveFeatureStatesOptions {
  /** Fallback for every declaration not covered by `overrides`; return undefined to use the declaration. */
  readonly baseline?: (id: string, declared: DeclaredFeature) => FeatureState | undefined
  /** Per-feature note attached to supported states (returns undefined for none). */
  readonly note?: (id: string, declared: DeclaredFeature) => LocalizedText | undefined
}

/**
 * One entry per declared feature, in declaration order: `overrides[id]` (live probe facts) win, then
 * `baseline`, then the declaration itself. Features the probe did not measure are never `unknown`.
 */
export function deriveFeatureStates(
  product: Pick<ProductManifest, 'features'>,
  overrides: Readonly<Record<string, FeatureState>> = {},
  options: DeriveFeatureStatesOptions = {},
): Record<string, FeatureState> {
  const features: Record<string, FeatureState> = {}
  for (const [id, declared] of Object.entries(product.features)) {
    const override = overrides[id]
    if (override !== undefined) { features[id] = override; continue }
    const baseline = options.baseline?.(id, declared)
    if (baseline !== undefined) { features[id] = baseline; continue }
    const state = declaredFeatureState(declared)
    if (state.state === 'supported') {
      const note = options.note?.(id, declared)
      if (note !== undefined) features[id] = { ...state, note }
      else features[id] = state
      continue
    }
    features[id] = state
  }
  return features
}
