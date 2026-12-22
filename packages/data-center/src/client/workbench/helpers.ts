/** Small pure helpers shared by the v2 workbench views. No DOM access, no Node builtins. */
import type {
  EffectiveCapabilities, FeatureState, JsonObject, LocalizedText, ObjectKind, ProductManifest,
} from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionView, DriverCatalogView as CatalogView, TargetRequest } from '../../shared/types.ts'
import { addressSummary } from './connection-address.ts'

/** Tab title from the first non-empty SQL line; keeps the current (or a numbered) fallback when empty. */
export function titleOf(text: string, fallback: string): string {
  const line = text.split('\n').find((candidate) => candidate.trim() !== '')?.trim() ?? ''
  return line === '' ? fallback : line.slice(0, 48)
}

/** The SDK's `localized()` lives in the runtime wire module; the browser only imports wire types. */
export function localized(text: LocalizedText | undefined, language = 'zh'): string {
  if (text === undefined) return ''
  if (typeof text === 'string') return text
  return text[language] ?? text.zh ?? text.en ?? Object.values(text)[0] ?? ''
}

export function manifestFor(drivers: CatalogView, driverId: string, productId: string): ProductManifest | undefined {
  const pack = drivers.packs.find((candidate) => candidate.id === driverId)
  const product = pack?.products.find((candidate) => candidate.manifest.id === productId)
  return product?.manifest
}

export function productLabelOf(drivers: CatalogView, driverId: string, productId: string): string {
  const manifest = manifestFor(drivers, driverId, productId)
  if (manifest !== undefined) return localized(manifest.label)
  return `${driverId} / ${productId}`
}

export function defaultOptions(manifest: ProductManifest | undefined): JsonObject {
  if (manifest === undefined) return {}
  const out: JsonObject = { ...(manifest.defaultOptions ?? {}) }
  for (const field of manifest.fields) {
    if (out[field.key] === undefined && field.default !== undefined) out[field.key] = field.default
  }
  return out
}

/** The namespace a target starts with: the first manifest namespace level read from the connection's options. */
export function namespaceOf(connection: Pick<ConnectionView, 'options'>, manifest: ProductManifest | undefined): string[] {
  const level = manifest?.namespaces[0]
  if (level === undefined) return []
  const value = connection.options[level.key]
  return typeof value === 'string' && value !== '' ? [value] : []
}

export function targetKey(target: TargetRequest): string {
  return JSON.stringify([target.connectionId, target.expectedRevision ?? null, target.namespace ?? []])
}

export function targetFromConnection(connection: ConnectionView, drivers: CatalogView): TargetRequest {
  const manifest = manifestFor(drivers, connection.driverId, connection.productId)
  const namespace = namespaceOf(connection, manifest)
  return {
    connectionId: connection.id,
    expectedRevision: connection.revision,
    ...(namespace.length > 0 ? { namespace } : {}),
  }
}

/** One address line for a connection (sidebar rows, status bar, detail headers): manifest roles first, product label last. */
export function connectionAddress(connection: Pick<ConnectionView, 'options' | 'driverId' | 'productId' | 'productLabel'>, drivers: CatalogView): string {
  const manifest = manifestFor(drivers, connection.driverId, connection.productId)
  const fallback = connection.productLabel ?? productLabelOf(drivers, connection.driverId, connection.productId)
  return addressSummary(connection.options, manifest, fallback)
}

export function isSupported(capabilities: EffectiveCapabilities | undefined, id: string): boolean {
  return capabilities?.features[id]?.state === 'supported'
}

const REASONS: Record<string, string> = {
  unsupported: '不支持',
  version: '服务器版本不支持',
  privilege: '权限不足',
  configuration: '未配置',
  'probe-failed': '能力探测失败',
}

/** A short Chinese reason for a non-supported feature (undefined when supported). */
export function featureReason(feature: FeatureState | undefined, language = 'zh'): string | undefined {
  if (feature === undefined) return '尚未探测能力'
  if (feature.state === 'supported') return undefined
  if (feature.state === 'unknown') return '能力未知（尚未探测）'
  const message = localized(feature.message, language)
  const base = REASONS[feature.reason] ?? feature.reason
  return message === '' || message === base ? base : `${base}：${message}`
}

/** Chinese labels for catalog object kinds; unknown kinds keep their raw name. */
export function objectKindLabel(kind: string): string {
  switch (kind) {
    case 'table': return '表'
    case 'view': return '视图'
    case 'materialized-view': return '物化视图'
    case 'procedure': return '存储过程'
    case 'function': return '函数'
    default: return kind
  }
}

/** One-letter glyph for compact object lists (search hits). */
export function objectKindGlyph(kind: string): string {
  switch (kind) {
    case 'table': return 'T'
    case 'view': return 'V'
    case 'materialized-view': return 'M'
    case 'procedure': return 'P'
    case 'function': return 'F'
    default: return 'O'
  }
}

/** Stable identity of a catalog object reference inside one namespace listing. */
export function objectInfoKey(kind: ObjectKind | string, schema: string | undefined, name: string): string {
  return `${kind}.${schema ?? ''}.${name}`
}

export function formatClock(value: number): string {
  try {
    const date = new Date(value)
    const pad = (n: number): string => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  } catch {
    return String(value)
  }
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function shortId(id: string, length = 8): string {
  return id.length <= length ? id : `${id.slice(0, length)}…`
}

export function newId(prefix: string): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  const random = cryptoLike?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}-${random}`
}
