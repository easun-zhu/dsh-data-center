import type { JsonValue } from '@dsh-data-center/driver-sdk/wire'

/**
 * Non-enumerable carrier for audit-only facts that must not cross the typed RPC boundary. A route
 * attaches it to its ordinary result; the dispatcher reads it before result schema parsing.
 */
export const AUDIT_DETAIL = Symbol('dsh.data-center.audit-detail')

export function withAuditDetail<T>(value: T, detail: Exclude<JsonValue, null | string | number | boolean | JsonValue[]>): T {
  Object.defineProperty(value as object, AUDIT_DETAIL, { value: detail, enumerable: false, configurable: true })
  return value
}

export function auditDetailOf(value: unknown): Readonly<Record<string, JsonValue>> | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const detail = (value as Record<PropertyKey, unknown>)[AUDIT_DETAIL]
  return typeof detail === 'object' && detail !== null && !Array.isArray(detail) ? detail as Record<string, JsonValue> : undefined
}
