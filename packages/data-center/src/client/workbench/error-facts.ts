/**
 * What an error card shows about a failure: the Host's code and message, the driver's
 * classification (`kind`), the vendor code and SQLSTATE, and the structured server facts
 * (constraint, table, column, hint, position). One pure projection for every place a failure
 * is shown — the result area, the statement overview, the table editor — so a constraint
 * violation looks the same wherever it surfaces and the vendor code is never lost.
 */
import type { DriverErrorDetails, DriverErrorKind } from '@dsh-data-center/driver-sdk/wire'
import { t } from '../i18n.ts'

export interface ErrorFacts {
  readonly code: string
  readonly message: string
  /** Driver classification (`constraint`, `data`, `syntax`, …) when the server gave one. */
  readonly kind?: DriverErrorKind
  readonly driverCode?: string
  readonly sqlState?: string
  readonly details?: DriverErrorDetails
  /** Host trace id of the invocation, when the error crossed the Remote boundary. */
  readonly traceId?: string
}

/** Any failure shape the Client holds: `RunFailure`, `UiError`, or a nested DomainError `details` record. */
export interface ErrorSource {
  readonly code: string
  readonly message: string
  readonly kind?: string
  readonly driverCode?: string
  readonly sqlState?: string
  readonly details?: unknown
  readonly traceId?: string
}

const KINDS: readonly string[] = ['auth', 'permission', 'syntax', 'constraint', 'data', 'cancelled', 'timeout', 'disconnect', 'transient', 'unsupported', 'protocol', 'not-found', 'unknown']

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** The structured server facts when `details` carries them (every field optional). */
function factsOf(value: unknown): DriverErrorDetails | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const out: { constraint?: string; table?: string; column?: string; hint?: string; position?: number } = {}
  const constraint = text(record.constraint); if (constraint !== undefined) out.constraint = constraint
  const table = text(record.table); if (table !== undefined) out.table = table
  const column = text(record.column); if (column !== undefined) out.column = column
  const hint = text(record.hint); if (hint !== undefined) out.hint = hint
  const position = typeof record.position === 'number' && Number.isFinite(record.position) && record.position > 0 ? Math.trunc(record.position) : undefined
  if (position !== undefined) out.position = position
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * Normalises any failure shape. A `details` record that itself carries the driver classification
 * (`{ kind, driverCode, sqlState, details }`, the Host's DomainError shape) is unwrapped once.
 */
export function errorFactsOf(error: ErrorSource | undefined | null): ErrorFacts | undefined {
  if (error === undefined || error === null) return undefined
  let kind = text(error.kind)
  let driverCode = text(error.driverCode)
  let sqlState = text(error.sqlState)
  let details = error.details
  const traceId = text(error.traceId)
  const nested = recordOf(error.details)
  if (nested !== undefined && (nested.kind !== undefined || nested.driverCode !== undefined || nested.sqlState !== undefined || nested.details !== undefined)) {
    kind = text(nested.kind) ?? kind
    driverCode = text(nested.driverCode) ?? driverCode
    sqlState = text(nested.sqlState) ?? sqlState
    details = nested.details ?? error.details
  }
  const facts = factsOf(details)
  return {
    code: error.code, message: error.message,
    ...(kind !== undefined && KINDS.includes(kind) ? { kind: kind as DriverErrorKind } : {}),
    ...(driverCode === undefined ? {} : { driverCode }), ...(sqlState === undefined ? {} : { sqlState }),
    ...(facts === undefined ? {} : { details: facts }),
    ...(traceId === undefined ? {} : { traceId }),
  }
}

/** Chinese label of a driver classification; unknown kinds keep their raw name. */
export function errorKindLabel(kind: string): string {
  switch (kind) {
    case 'auth': return t('认证失败')
    case 'permission': return t('权限不足')
    case 'syntax': return t('语法错误')
    case 'constraint': return t('约束冲突')
    case 'data': return t('数据错误')
    case 'cancelled': return t('已取消')
    case 'timeout': return t('超时')
    case 'disconnect': return t('连接断开')
    case 'transient': return t('临时故障')
    case 'unsupported': return t('不支持')
    case 'protocol': return t('协议错误')
    case 'not-found': return t('对象不存在')
    default: return kind
  }
}

/** Severity class of a kind: `data` and `constraint` are the server rejecting a value, shown alike. */
export function errorKindClass(kind: DriverErrorKind | undefined): 'data' | 'session' | 'muted' {
  if (kind === 'constraint' || kind === 'data' || kind === 'syntax' || kind === 'not-found' || kind === 'permission' || kind === 'auth' || kind === 'unsupported') return 'data'
  if (kind === 'disconnect' || kind === 'protocol' || kind === 'timeout' || kind === 'transient') return 'session'
  return 'muted'
}

/** `[code] message` — the one-line form every surface keeps. */
export function errorHeadline(facts: ErrorFacts): string {
  return `[${facts.code}] ${facts.message}`.trim()
}

/** Vendor code and SQLSTATE as one bracketed tail (`(1062) [23000]`). */
export function errorCodesText(facts: ErrorFacts): string {
  return `${facts.driverCode === undefined ? '' : ` (${facts.driverCode})`}${facts.sqlState === undefined ? '' : ` [${facts.sqlState}]`}`
}

/** The server's structured facts as display lines; empty when the server gave none. */
export function errorFactLines(facts: ErrorFacts): readonly string[] {
  const details = facts.details
  if (details === undefined) return []
  const lines: string[] = []
  if (details.constraint !== undefined) lines.push(t('约束：{name}', { name: details.constraint }))
  if (details.table !== undefined || details.column !== undefined) lines.push(t('位置：{table}{column}', { table: details.table ?? '?', column: details.column === undefined ? '' : `.${details.column}` }))
  if (details.position !== undefined) lines.push(t('语句第 {position} 个字符附近', { position: details.position }))
  return lines
}

/** The server's hint (PostgreSQL `HINT`), shown verbatim; undefined when absent. */
export function errorHint(facts: ErrorFacts): string | undefined {
  return facts.details?.hint
}
