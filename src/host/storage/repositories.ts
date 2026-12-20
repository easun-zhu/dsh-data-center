/**
 * The Domain's repository ports, implemented over the storage domain and DSH's credential service.
 * Nothing above `host/` sees a KvTable or a CredentialRef: the service talks to ConnectionStore,
 * PolicyRepository and CredentialResolver only.
 */
import { DomainError, type AiPolicy, type ConnectionId, type EditorLayout, type SessionBinding } from '../../shared/index.ts'
import { bindingKey, type ConnectionRecord, type ConnectionStore, type CredentialResolver, type PolicyRepository, type SessionBindingStore } from '../domain/index.ts'
import { editorLayoutRecord, type DataCenterDomain, type Preferences } from './spec.ts'

const POLICY_KEY = 'default'
const PREFERENCES_KEY = 'default'

export class DomainConnectionStore implements ConnectionStore {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async list(): Promise<readonly ConnectionRecord[]> {
    return [...this.#domain.table('connections').entries()].map(([, record]) => Object.freeze(record))
  }

  async get(id: ConnectionId): Promise<ConnectionRecord | undefined> {
    const record = this.#domain.table('connections').get(id)
    return record === undefined ? undefined : Object.freeze(record)
  }

  async put(record: ConnectionRecord): Promise<void> {
    await this.#domain.table('connections').put(record.id, record)
  }

  async delete(id: ConnectionId): Promise<boolean> {
    return this.#domain.table('connections').delete(id)
  }
}

export class DomainPolicyRepository implements PolicyRepository {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async save(next: AiPolicy): Promise<void> {
    await this.#domain.table('policy').update(POLICY_KEY, () => next)
  }
}

export class DomainPreferences {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async lastConnectionId(): Promise<ConnectionId | null> {
    return this.#domain.global.get().lastConnectionId
  }

  async setLastConnectionId(id: ConnectionId | null): Promise<void> {
    await this.#domain.global.set({ lastConnectionId: id })
  }

  async layout(): Promise<Readonly<Record<string, string>>> {
    const record: Preferences | undefined = this.#domain.table('preferences').get('default')
    return record === undefined ? {} : record.layout
  }

  /** The editor strip as it was last saved (design §12); null before the first save. */
  async editorLayout(): Promise<EditorLayout | null> {
    return this.#domain.table('preferences').get(PREFERENCES_KEY)?.editor ?? null
  }

  /**
   * Replaces the editor strip, keeping the splitter positions; the record is validated here first so
   * an oversized or malformed strip is refused with a reason instead of failing inside the storage
   * domain. `put` rather than `update`: the record may not exist yet.
   */
  async saveEditorLayout(layout: EditorLayout): Promise<void> {
    const parsed = editorLayoutRecord.safeParse(layout)
    if (!parsed.success) {
      throw new DomainError('database/invalid-request', 'The editor layout could not be saved: it is malformed or too large.', {
        fields: parsed.error.issues.map((issue) => issue.path.join('.')),
      })
    }
    const table = this.#domain.table('preferences')
    const current = table.get(PREFERENCES_KEY)
    await table.put(PREFERENCES_KEY, { layout: current?.layout ?? {}, editor: parsed.data as unknown as EditorLayout })
  }
}

/** Conversation → connection bindings, one row per conversation and connection (`ai_sessions`, design §5.2 / D21). */
export class DomainSessionBindingStore implements SessionBindingStore {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async list(): Promise<readonly SessionBinding[]> {
    // Rows written before M3 round 1 carry no `database` (the connection's default), before D21 no `role` (primary).
    return [...this.#domain.table('ai_sessions').entries()].map(([, record]) => Object.freeze({ ...record, database: record.database ?? null, role: record.role ?? 'primary' }))
  }

  async put(record: SessionBinding): Promise<void> {
    await this.#domain.table('ai_sessions').put(bindingKey(record.sessionId, record.connectionId), record)
  }

  async remove(sessionId: string, connectionId: ConnectionId): Promise<void> {
    await this.#domain.table('ai_sessions').delete(bindingKey(sessionId, connectionId))
  }
}

/** The slice of DSH's `ctx.credentials` the resolver needs; the branded ref type stays inside DSH. */
export interface CredentialServiceLike {
  resolve(ref: never): Promise<{ value: string } | undefined>
  describe(ref: never): Promise<{ configured: boolean }>
  set(ref: never, value: string): Promise<void>
  unset(ref: never): Promise<void>
}

/**
 * Values live in DSH's credential store; our records carry only the reference. Without a mounted
 * credential service the launch environment stands in for reads (DSH's own one-shot rule), and a
 * typed password cannot be stored.
 */
export class DshCredentialResolver implements CredentialResolver {
  readonly #credentials: CredentialServiceLike | undefined

  constructor(credentials: CredentialServiceLike | undefined) {
    this.#credentials = credentials
  }

  async resolve(ref: string): Promise<string | undefined> {
    if (this.#credentials === undefined) return ambient(ref)
    return (await this.#credentials.resolve(ref as never))?.value
  }

  async configured(ref: string): Promise<boolean> {
    if (this.#credentials === undefined) return ambient(ref) !== undefined
    return (await this.#credentials.describe(ref as never)).configured
  }

  async store(ref: string, value: string): Promise<void> {
    if (this.#credentials === undefined) {
      throw new DomainError('database/unsupported', 'No credential store is mounted; set the password through the environment instead.', { passwordRef: ref })
    }
    await this.#credentials.set(ref as never, value)
  }

  async remove(ref: string): Promise<void> {
    // Without a credential service the value, if any, is ambient (launch environment): not ours to remove.
    await this.#credentials?.unset(ref as never)
  }
}

function ambient(ref: string): string | undefined {
  const value = process.env[ref]
  return value === undefined || value === '' ? undefined : value
}
