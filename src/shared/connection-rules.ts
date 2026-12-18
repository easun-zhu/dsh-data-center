/**
 * Connection-definition rules shared by the two halves: the Host is authoritative and refuses the first
 * issue before anything is saved, dialled or opened; the Client runs the same function for inline form
 * feedback in the user's language. Issues carry a stable `rule` instead of text so each half words them
 * its own way — the UI never parses Host messages (see errors.ts).
 */
import type { ConnectionInput, Engine, Flavor, TlsMode } from './contracts.ts'

/** Where an issue sits; the Client renders it under the matching form field. */
export const CONNECTION_FIELDS = [
  'connection', 'name', 'engine', 'flavor', 'host', 'port', 'user', 'database', 'auth.kind', 'auth.passwordRef', 'tls',
] as const
export type ConnectionField = (typeof CONNECTION_FIELDS)[number]

export type ConnectionRule =
  /** A mandatory field is missing. */
  | 'required'
  | 'unsupported-engine'
  | 'unsupported-flavor'
  /** Not an integer in 1..65535. */
  | 'port-range'
  /** `auth.kind` is neither "none" nor "env". */
  | 'bad-auth'
  /** The credential reference is not an environment-variable name. */
  | 'bad-ref'
  /** A typed password but no reference to store it under. */
  | 'password-needs-ref'
  | 'bad-tls'

export interface ConnectionIssue {
  readonly field: ConnectionField
  readonly rule: ConnectionRule
}

export const CONNECTION_ENGINES: readonly Engine[] = ['mysql', 'postgres', 'sqlite', 'oracle']
export const CONNECTION_FLAVORS: readonly Flavor[] = ['native', 'oceanbase']
export const CONNECTION_TLS_MODES: readonly TlsMode[] = ['disabled', 'unverified', 'verified']
/** DSH credential references are environment-variable names (`ctx.credentials` semantics, S0 finding 2). */
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Required text fields, in form order; the Client marks exactly these with `*`. */
export const REQUIRED_CONNECTION_FIELDS: readonly ConnectionField[] = ['name', 'host', 'port', 'user']

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Every rule a connection definition must satisfy, in form order; empty when it is acceptable.
 * `password` is the secret typed in the form (never part of the record): when given, it needs a
 * reference to be stored under. The Host receives untrusted JSON at the Remote boundary, so every field
 * is checked for shape before value and the argument is typed `unknown`.
 */
export function connectionIssues(input: unknown, password?: string): readonly ConnectionIssue[] {
  if (input === null || typeof input !== 'object') return [{ field: 'connection', rule: 'required' }]
  const definition = input as Readonly<Record<string, unknown>>
  const issues: ConnectionIssue[] = []
  if (text(definition.name) === '') issues.push({ field: 'name', rule: 'required' })
  if (!CONNECTION_ENGINES.includes(definition.engine as Engine)) issues.push({ field: 'engine', rule: 'unsupported-engine' })
  if (!CONNECTION_FLAVORS.includes(definition.flavor as Flavor)) issues.push({ field: 'flavor', rule: 'unsupported-flavor' })
  if (text(definition.host) === '') issues.push({ field: 'host', rule: 'required' })
  const port = definition.port
  if (port === undefined || port === null || port === '' || (typeof port === 'number' && Number.isNaN(port))) {
    issues.push({ field: 'port', rule: 'required' })
  } else if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    issues.push({ field: 'port', rule: 'port-range' })
  }
  if (text(definition.user) === '') issues.push({ field: 'user', rule: 'required' })
  const auth = definition.auth
  const kind = auth !== null && typeof auth === 'object' ? (auth as { readonly kind?: unknown }).kind : undefined
  if (kind !== 'none' && kind !== 'env') {
    issues.push({ field: 'auth.kind', rule: 'bad-auth' })
  } else if (kind === 'env') {
    const ref = (auth as { readonly passwordRef?: unknown }).passwordRef
    if (typeof ref !== 'string' || !CREDENTIAL_REF_PATTERN.test(ref)) issues.push({ field: 'auth.passwordRef', rule: 'bad-ref' })
  } else if (password !== undefined && password !== '') {
    issues.push({ field: 'auth.passwordRef', rule: 'password-needs-ref' })
  }
  if (!CONNECTION_TLS_MODES.includes(definition.tls as TlsMode)) issues.push({ field: 'tls', rule: 'bad-tls' })
  return issues
}

/** The first issue, or undefined when the definition satisfies every rule — the Host's gate before save / test / open. */
export function firstConnectionIssue(input: unknown, password?: string): ConnectionIssue | undefined {
  return connectionIssues(input, password)[0]
}
