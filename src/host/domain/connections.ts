/**
 * Connections: records without secrets (design §11), credentials by reference, adapters by product.
 * The Domain resolves a credential only at the moment a connection opens; a record never carries it.
 */
import {
  DomainError,
  type ConnectionAuth, type ConnectionColor, type ConnectionId, type ConnectionInput, type ConnectionIssue, type ConnectionView,
  type Engine, type Flavor, type ServerInfo, type TlsMode, connectionColorOf, firstConnectionIssue, normalizeEnvironment,
} from '../../shared/index.ts'
import type { AdapterResolver, Connection, ResolvedConnection } from '../ports/index.ts'
import { requireProduct, type ProductProfile } from './product-profile.ts'

export interface ConnectionRecord {
  readonly id: ConnectionId
  readonly name: string
  readonly engine: Engine
  readonly flavor: Flavor
  readonly host: string
  readonly port: number
  readonly user: string
  readonly database: string
  readonly auth: ConnectionAuth
  readonly tls: TlsMode
  readonly readOnly: boolean
  readonly revision: number
  readonly createdAt: number
  readonly updatedAt: number
  /** D27: absent on records written before M4 round 5 (read as "no environment" / `neutral`). */
  readonly environment?: string
  readonly color?: ConnectionColor
}

/** Persistence of connection records; implemented over the storage domain (host/storage). */
export interface ConnectionStore {
  list(): Promise<readonly ConnectionRecord[]>
  get(id: ConnectionId): Promise<ConnectionRecord | undefined>
  put(record: ConnectionRecord): Promise<void>
  delete(id: ConnectionId): Promise<boolean>
}

/** Credential references by environment-variable name (DSH `ctx.credentials` semantics). */
export interface CredentialResolver {
  resolve(ref: string): Promise<string | undefined>
  configured(ref: string): Promise<boolean>
  store(ref: string, value: string): Promise<void>
  /** Removes a stored value from the writable source (DSH `unset`); a no-op when the reference is absent. */
  remove(ref: string): Promise<void>
}

export interface ConnectionRegistryDeps {
  readonly store: ConnectionStore
  readonly credentials: CredentialResolver
  readonly adapters: AdapterResolver
  readonly newId?: () => string
  readonly now?: () => number
}

type ConnectionFields = Omit<ConnectionRecord, 'id' | 'revision' | 'createdAt' | 'updatedAt'>

function invalid(field: string, message: string): never {
  throw new DomainError('database/invalid-request', message, { field })
}

/** English wording of the shared rules for the Domain (logs, tools); the UI words the same `rule` itself. */
function hostMessage(issue: ConnectionIssue, input: ConnectionInput): string {
  switch (issue.rule) {
    case 'required':
      if (issue.field === 'connection') return 'A connection definition is required.'
      if (issue.field === 'name') return 'A connection name is required.'
      if (issue.field === 'host') return 'A host is required.'
      if (issue.field === 'port') return 'A port is required.'
      if (issue.field === 'database') return 'A database file is required.'
      return 'A user is required.'
    case 'unsupported-engine': return `Unsupported engine "${String(input.engine)}".`
    case 'unsupported-flavor': return `Unsupported flavor "${String(input.flavor)}".`
    case 'port-range': return 'Port must be an integer between 1 and 65535.'
    case 'bad-auth': return 'auth.kind must be "env" or "none".'
    case 'bad-ref': return 'The credential reference must be an environment-variable name (letters, digits, underscores).'
    case 'password-needs-ref': return 'A password needs an env credential reference.'
    case 'bad-tls': return 'tls must be disabled, unverified or verified.'
    case 'bad-environment': return 'The environment label must be at most 30 characters once trimmed.'
    case 'bad-color': return 'color must be one of business, success, warn, error, neutral.'
  }
}

/**
 * The Host's gate before save / test / open: the shared rules (src/shared/connection-rules.ts) are the
 * single source, this throws on the first issue, and the returned fields are the trimmed, frozen record.
 * `password` is the typed secret, when one is given: it must have a reference to be stored under.
 */
export function validateConnectionInput(input: ConnectionInput, password?: string): ConnectionFields {
  const issue = firstConnectionIssue(input, password)
  if (issue !== undefined) invalid(issue.field, hostMessage(issue, input))
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const sqlite = input.engine === 'sqlite'
  // SQLite has no server: whatever a caller sends for the network fields is normalised away.
  const host = sqlite ? '' : typeof input.host === 'string' ? input.host.trim() : ''
  const user = sqlite ? '' : typeof input.user === 'string' ? input.user.trim() : ''
  const port = sqlite ? 0 : typeof input.port === 'number' ? input.port : Number(input.port)
  // D27: a blank environment is stored as "none" (field omitted), an absent tint as `neutral`.
  const environment = normalizeEnvironment(input.environment)
  return Object.freeze({
    name,
    engine: input.engine,
    flavor: input.flavor,
    host,
    port,
    user,
    database: typeof input.database === 'string' ? input.database.trim() : '',
    auth: Object.freeze({ ...input.auth }) as ConnectionAuth,
    tls: sqlite ? 'disabled' : input.tls,
    readOnly: input.readOnly === true,
    ...(environment === '' ? {} : { environment }),
    color: connectionColorOf(input.color),
  })
}

export class ConnectionRegistry {
  readonly #store: ConnectionStore
  readonly #credentials: CredentialResolver
  readonly #adapters: AdapterResolver
  readonly #newId: () => string
  readonly #now: () => number

  constructor(deps: ConnectionRegistryDeps) {
    this.#store = deps.store
    this.#credentials = deps.credentials
    this.#adapters = deps.adapters
    this.#newId = deps.newId ?? (() => crypto.randomUUID())
    this.#now = deps.now ?? Date.now
  }

  async list(): Promise<readonly ConnectionView[]> {
    const records = await this.#store.list()
    return Promise.all(records.map((record) => this.view(record)))
  }

  async get(id: ConnectionId): Promise<ConnectionRecord> {
    const record = await this.#store.get(id)
    if (record === undefined) throw new DomainError('database/connection-not-found', 'No such connection.', { connectionId: id })
    return record
  }

  /**
   * Creates or replaces a record; a typed password goes to the credential store under the record's
   * reference. A record that moves to another reference (the form derives it from the connection
   * name, so a rename moves it) or stops using one takes its password along: see `#relocateCredential`.
   */
  async save(input: ConnectionInput, password?: string): Promise<ConnectionView> {
    const fields = validateConnectionInput(input, password)
    requireProduct(fields.engine, fields.flavor)
    const id = input.id ?? this.#newId()
    const existing = input.id === undefined ? undefined : await this.#store.get(id)
    if (input.id !== undefined && existing === undefined) {
      throw new DomainError('database/connection-not-found', 'No such connection to update.', { connectionId: id })
    }
    if (password !== undefined && password !== '') {
      // Unreachable past validation; kept so the store call below stays narrowed.
      if (fields.auth.kind !== 'env') invalid('auth.passwordRef', 'A password needs an env credential reference.')
      await this.#credentials.store(fields.auth.passwordRef, password)
    }
    const now = this.#now()
    const record: ConnectionRecord = Object.freeze({
      ...fields,
      id,
      revision: (existing?.revision ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    await this.#store.put(record)
    if (existing !== undefined) await this.#relocateCredential(existing, record)
    return this.view(record)
  }

  async delete(id: ConnectionId): Promise<void> {
    const record = await this.#store.get(id)
    if (record === undefined || !(await this.#store.delete(id))) {
      throw new DomainError('database/connection-not-found', 'No such connection.', { connectionId: id })
    }
    if (record.auth.kind === 'env') await this.#forgetCredentialIfUnshared(record.auth.passwordRef, record.id)
  }

  /**
   * A saved record that no longer names its previous reference takes that reference's password along:
   * the value under the old name is copied to the new one when the new one has none (a rename must
   * keep the connection connectable; a value the environment already provides under the new name
   * is left to it), then the old reference is dropped when no other record names it. Called after the
   * record is written, so "names it" reads the saved state.
   */
  async #relocateCredential(previous: ConnectionRecord, next: ConnectionRecord): Promise<void> {
    if (previous.auth.kind !== 'env') return
    const from = previous.auth.passwordRef
    const to = next.auth.kind === 'env' ? next.auth.passwordRef : undefined
    if (to === from) return
    if (to !== undefined && !(await this.#credentials.configured(to))) {
      const secret = await this.#credentials.resolve(from)
      if (secret !== undefined && secret !== '') await this.#credentials.store(to, secret)
    }
    await this.#forgetCredentialIfUnshared(from, next.id)
  }

  /**
   * The password under `ref` goes with the record that stopped naming it — unless another record still
   * names the same reference (imported definitions may share one). Best effort: the record is already
   * saved or gone, and an orphaned secret is harmless next to a "delete failed" the user cannot act on.
   */
  async #forgetCredentialIfUnshared(ref: string, exceptId: ConnectionId): Promise<void> {
    const others = await this.#store.list()
    if (others.some((other) => other.id !== exceptId && other.auth.kind === 'env' && other.auth.passwordRef === ref)) return
    await this.#credentials.remove(ref).catch(() => undefined)
  }

  /** Opens a connection to the described server without saving anything; used by the form's "test". */
  async test(input: ConnectionInput, password?: string, signal?: AbortSignal): Promise<ServerInfo> {
    const fields = validateConnectionInput(input)
    const product = requireProduct(fields.engine, fields.flavor)
    const resolved = await this.#resolve({ id: 'test', ...fields, revision: 0, createdAt: 0, updatedAt: 0 }, product, password, signal)
    const connection = await this.#adapters.resolve(fields.engine, fields.flavor).connect(resolved, signal)
    try {
      return await connection.serverInfo()
    } finally {
      await connection.close()
    }
  }

  /**
   * Opens a dedicated connection; `database` overrides the record's configured default database (a SQL
   * tab's or a conversation's choice). `forceReadOnly` opens a writable record as a read-only session —
   * what a comparison connection of a conversation always is (D21), enforced by the driver.
   */
  async open(record: ConnectionRecord, signal?: AbortSignal, database?: string, options: { readonly forceReadOnly?: boolean } = {}): Promise<Connection> {
    const product = requireProduct(record.engine, record.flavor)
    const resolved = await this.#resolve(record, product, undefined, signal, database, options.forceReadOnly === true)
    return this.#adapters.resolve(record.engine, record.flavor).connect(resolved, signal)
  }

  async view(record: ConnectionRecord): Promise<ConnectionView> {
    const credentialConfigured = record.auth.kind === 'env' && await this.#credentials.configured(record.auth.passwordRef)
    return Object.freeze({
      id: record.id,
      name: record.name,
      engine: record.engine,
      flavor: record.flavor,
      host: record.host,
      port: record.port,
      user: record.user,
      database: record.database,
      auth: record.auth,
      credentialConfigured,
      tls: record.tls,
      readOnly: record.readOnly,
      revision: record.revision,
      // Normalised for the UI (D27): old records read as "no environment" / `neutral`.
      environment: normalizeEnvironment(record.environment),
      color: connectionColorOf(record.color),
    })
  }

  async #resolve(record: ConnectionRecord, product: ProductProfile, password: string | undefined, signal?: AbortSignal, database?: string, forceReadOnly = false): Promise<ResolvedConnection> {
    let secret = password
    if (secret === undefined && record.auth.kind === 'env') {
      secret = await this.#credentials.resolve(record.auth.passwordRef)
      if (secret === undefined || secret === '') {
        // `field` lets the form show this under its password input: the usual cause is an empty password on a new connection.
        throw new DomainError('database/auth-failed', `Credential "${record.auth.passwordRef}" is not configured.`, { passwordRef: record.auth.passwordRef, field: 'password' })
      }
    }
    signal?.throwIfAborted()
    return Object.freeze({
      id: record.id,
      engine: record.engine,
      flavor: record.flavor,
      product: Object.freeze({
        key: product.key, engine: product.engine, flavor: product.flavor,
        displayName: product.displayName, minimumVersion: product.minimumVersion,
      }),
      host: record.host,
      port: record.port,
      user: record.user,
      ...(secret === undefined ? {} : { password: secret }),
      ...((database ?? record.database) === '' ? {} : { database: database ?? record.database }),
      // SQLite's "database" is the file; the adapter opens exactly that file whatever a picker chose.
      ...(record.engine === 'sqlite' ? { path: record.database } : {}),
      // Oracle's "database" is the service name; a picker's choice is a schema and must not change the dial.
      ...(record.engine === 'oracle' ? { service: record.database } : {}),
      tls: record.tls,
      readOnly: record.readOnly || forceReadOnly,
    })
  }
}
