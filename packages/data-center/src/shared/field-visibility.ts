/**
 * Connection-form field visibility, shared by the Host's authoritative validation and the Client's
 * manifest form. A condition compares one gate field with `equals`, `notEquals` or membership in
 * `in`; the gate value is resolved through the same explicit → product default → field default chain
 * as validation.
 */
import type { FieldSpec, JsonObject, JsonValue, ProductManifest } from '@dsh-data-center/driver-sdk/wire'

/** The value validation sees for a field: explicit option, product default, then field default. */
export function resolvedFieldValue(manifest: ProductManifest, field: FieldSpec, options: JsonObject): JsonValue | undefined {
  const explicit = options[field.key]
  if (explicit !== undefined && explicit !== null) return explicit
  const productDefault = manifest.defaultOptions?.[field.key]
  if (productDefault !== undefined && productDefault !== null) return productDefault
  return field.default
}

/** Whether a gate value satisfies a field's visibility condition (no condition means visible). */
export function visibilityMatches(condition: FieldSpec['visibleWhen'], value: unknown): boolean {
  if (condition === undefined) return true
  const actual = JSON.stringify(value)
  if ('equals' in condition) return actual === JSON.stringify(condition.equals)
  if ('notEquals' in condition) return actual !== JSON.stringify(condition.notEquals)
  return condition.in.some((candidate) => JSON.stringify(candidate) === actual)
}

/** Whether `field` is shown for these options, resolving the gate field's default. */
export function fieldVisible(manifest: ProductManifest, field: FieldSpec, options: JsonObject): boolean {
  const condition = field.visibleWhen
  if (condition === undefined) return true
  const gate = manifest.fields.find((candidate) => candidate.key === condition.field)
  const value = gate === undefined ? options[condition.field] : resolvedFieldValue(manifest, gate, options)
  return visibilityMatches(condition, value)
}
