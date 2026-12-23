/**
 * One address summary for connection rows, the status bar and @connection mentions.
 * It is built from the product manifest's `FieldSpec.role` hints (never from option key names), with a
 * generic fallback that joins the set non-secret field values. Secrets never live in `options`.
 */
import type { FieldRole, FieldSpec, JsonObject, JsonValue, ProductManifest } from '@dsh-data-center/driver-sdk/wire'

function scalarText(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function fieldByRole(manifest: ProductManifest | undefined, role: FieldRole): FieldSpec | undefined {
  return manifest?.fields.find((field) => field.role === role)
}

function roleText(options: JsonObject, manifest: ProductManifest | undefined, role: FieldRole): string {
  const field = fieldByRole(manifest, role)
  return field === undefined ? '' : scalarText(options[field.key])
}

/** Set, non-secret values in manifest field order (all declared fields, or all options without a manifest). */
export function addressValues(options: JsonObject, manifest: ProductManifest | undefined, limit = 3): readonly string[] {
  const values = manifest === undefined
    ? Object.values(options).map(scalarText).filter((value) => value !== '')
    : manifest.fields.map((field) => scalarText(options[field.key])).filter((value) => value !== '')
  return values.slice(0, limit)
}

/**
 * `host:port/database`, `service`, the `path`, or the first set field values joined with ` · `.
 * `fallback` is used when nothing is configured yet (e.g. the product label).
 */
export function addressSummary(options: JsonObject, manifest: ProductManifest | undefined, fallback = ''): string {
  const host = roleText(options, manifest, 'host')
  const port = roleText(options, manifest, 'port')
  const database = roleText(options, manifest, 'database')
  if (host !== '') return `${host}${port === '' ? '' : `:${port}`}${database === '' ? '' : `/${database}`}`
  const service = roleText(options, manifest, 'service')
  if (service !== '') return service
  const path = roleText(options, manifest, 'path')
  if (path !== '') return path
  if (database !== '') return database
  const values = addressValues(options, manifest)
  return values.length === 0 ? fallback : values.join(' · ')
}
