/** DriverError translation for PostgreSQL and Node socket failures. No DSH runtime import. */
import type { DriverError } from '@dsh-data-center/driver-sdk/wire'

const KINDS: ReadonlySet<string> = new Set([
  'auth', 'permission', 'syntax', 'constraint', 'cancelled', 'timeout', 'disconnect', 'transient', 'unsupported', 'protocol', 'unknown',
])

const DISCONNECT_SQLSTATES: ReadonlySet<string> = new Set(['57P01', '57P02', '57P03', '57P04', '57P05'])
const DISCONNECT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'ENETDOWN', 'EHOSTDOWN', 'ERR_SOCKET_CLOSED', 'UND_ERR_SOCKET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE',
])
const TLS_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_SSL_WRONG_VERSION_NUMBER',
])

function isSqlState(code: string): boolean { return /^[0-9A-Z]{5}$/.test(code) }

export function makeDriverError(
  kind: DriverError['kind'], message: string,
  extra: { readonly driverCode?: string; readonly sqlState?: string; readonly retryable?: boolean } = {},
): DriverError {
  return {
    kind, message,
    retryable: extra.retryable ?? (kind === 'transient' || kind === 'timeout'),
    ...(extra.driverCode === undefined ? {} : { driverCode: extra.driverCode }),
    ...(extra.sqlState === undefined ? {} : { sqlState: extra.sqlState }),
  }
}

export const cancelledError = (): DriverError =>
  makeDriverError('cancelled', 'The statement was cancelled.', { driverCode: 'DC_CANCELLED', retryable: false })

function norm(value: unknown): DriverError | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  if (typeof candidate.kind !== 'string' || !KINDS.has(candidate.kind) || typeof candidate.message !== 'string') return undefined
  return makeDriverError(candidate.kind as DriverError['kind'], candidate.message, {
    ...(typeof candidate.driverCode === 'string' ? { driverCode: candidate.driverCode } : {}),
    ...(typeof candidate.sqlState === 'string' ? { sqlState: candidate.sqlState } : {}),
    ...(typeof candidate.retryable === 'boolean' ? { retryable: candidate.retryable } : {}),
  })
}

interface CodeMapping { readonly kind: DriverError['kind']; readonly retryable: boolean; readonly sqlState?: boolean }

function codeMapping(code: string): CodeMapping | undefined {
  if (code === '57014') return { kind: 'cancelled', retryable: false }
  if (code.startsWith('28')) return { kind: 'auth', retryable: false }
  if (code === '42501' || code === '25006') return { kind: 'permission', retryable: false }
  if (code === '42601' || (code.startsWith('42') && code !== '42501')) return { kind: 'syntax', retryable: false }
  if (code.startsWith('23')) return { kind: 'constraint', retryable: false }
  if (code === '40001' || code === '40P01' || code === '40003') return { kind: 'transient', retryable: true }
  if (code === '08P01') return { kind: 'protocol', retryable: false }
  if (code.startsWith('08')) return { kind: 'disconnect', retryable: false }
  if (DISCONNECT_SQLSTATES.has(code)) return { kind: 'disconnect', retryable: false }
  if (code.startsWith('0A')) return { kind: 'unsupported', retryable: false }
  if (code === '55P03' || code === '55006') return { kind: 'transient', retryable: true }
  if (code.startsWith('53')) return { kind: 'transient', retryable: true }
  if (code === 'ETIMEDOUT') return { kind: 'timeout', retryable: true }
  if (DISCONNECT_CODES.has(code)) return { kind: 'disconnect', retryable: false }
  if (TLS_CODES.has(code) || /^(?:ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY)/.test(code)) return { kind: 'disconnect', retryable: false }
  return undefined
}

export function classifyError(error: unknown): DriverError {
  const existing = norm(error)
  if (existing !== undefined) return existing
  const shape = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>
  const rawCode = typeof shape.code === 'string' ? shape.code : typeof shape.code === 'number' ? String(shape.code) : undefined
  const code = rawCode !== undefined && rawCode !== '' ? rawCode : undefined
  const message = typeof shape.message === 'string' && shape.message !== '' ? shape.message : String(error)
  const name = typeof shape.name === 'string' ? shape.name : ''
  const mapping = code === undefined ? undefined : codeMapping(code)
  if (mapping !== undefined) {
    return {
      kind: mapping.kind, message, retryable: mapping.retryable,
      ...(code === undefined ? {} : { driverCode: code }),
      ...(code !== undefined && isSqlState(code) ? { sqlState: code } : {}),
    }
  }
  if (name === 'AbortError' || code === 'ABORT_ERR') return makeDriverError('cancelled', message, { driverCode: code ?? 'ABORT_ERR', retryable: false })
  if (name === 'TimeoutError' || /timeout exceeded|timed out|timeout/i.test(message)) return makeDriverError('timeout', message, { ...(code === undefined ? {} : { driverCode: code }), retryable: true })
  if (/connection (?:terminated|error|ended)|not queryable|Connection terminated|server closed the connection|socket/i.test(message) || /SSL|TLS|certificate|self[- ]signed/i.test(message)) {
    return makeDriverError('disconnect', message, { ...(code === undefined ? {} : { driverCode: code }), retryable: false })
  }
  return {
    kind: 'unknown', message, retryable: false,
    ...(code === undefined ? {} : { driverCode: code }),
    ...(code !== undefined && isSqlState(code) ? { sqlState: code } : {}),
  }
}
