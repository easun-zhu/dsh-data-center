/**
 * Narrow credential port and the DSH rc.4 adapter. Secret values never enter connection records,
 * options, logs or audit; record keys derive from the immutable connection id and slot only.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SecretBinding, SecretStatus } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'

export interface StoredCredentialRecord {
  readonly kind: 'api-key' | 'grant'
  readonly key?: string
  readonly payload?: unknown
}

export interface CredentialStorePort {
  readRecord(key: string): Promise<StoredCredentialRecord | undefined>
  modifyRecord(key: string, mutate: (current: StoredCredentialRecord | undefined) => Promise<StoredCredentialRecord | undefined>): Promise<void>
  deleteRecord(key: string): Promise<void>
  readReference(ref: string): Promise<string | undefined>
  onRecordUpdated(listener: (key: string) => void): () => void
  onReferenceUpdated(listener: (ref: string) => void): () => void
}

/** DSH credentialKey grammar is `<scope>/<id>`; both segments lowercase hyphenated. */
export function credentialRecordKey(connectionId: string, slot: string): string {
  const connection = createHash('sha256').update(connectionId).digest('hex').slice(0, 32)
  const slotPart = slot.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '')
  return `dsh-data-center/c${connection}-${slotPart || 'secret'}`
}

/** A fresh immutable record key; publishing the connection record switches to it atomically. */
export function stagedCredentialRecordKey(connectionId: string, slot: string, token: string): string {
  const connection = createHash('sha256').update(connectionId).digest('hex').slice(0, 20)
  const slotPart = slot.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '')
  const nonce = token.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16)
  return `dsh-data-center/c${connection}-${slotPart || 'secret'}-${nonce}`
}

/** Resolves the current key. Records created before staged keys still use the stable v2 key. */
export function credentialKeyFor(
  connection: { readonly id: string; readonly credentialKeys?: Readonly<Record<string, string>> },
  slot: string,
): string {
  return connection.credentialKeys?.[slot] ?? credentialRecordKey(connection.id, slot)
}

function isRecordApi(service: unknown): service is {
  readRecord(key: string): Promise<StoredCredentialRecord | undefined>
  modifyRecord(key: string, mutate: (current: StoredCredentialRecord | undefined) => Promise<StoredCredentialRecord | undefined>): Promise<unknown>
  deleteRecord(key: string): Promise<void>
} {
  if (service === null || typeof service !== 'object') return false
  const candidate = service as Record<string, unknown>
  return typeof candidate.readRecord === 'function' && typeof candidate.modifyRecord === 'function' && typeof candidate.deleteRecord === 'function'
}

/** Production adapter for the rc.4 credentials service. Missing APIs fail closed, never rename refs. */
export class DshCredentialStoreAdapter implements CredentialStorePort {
  readonly #service: unknown
  readonly #ctx: Context
  constructor(ctx: Context) {
    this.#ctx = ctx
    this.#service = ctx.get('credentials' as never)
  }

  #api() {
    if (!isRecordApi(this.#service)) throw new DomainError('database/credentials-api-incompatible', 'The mounted credential service lacks durable record APIs (readRecord/modifyRecord/deleteRecord).')
    return this.#service
  }
  async readRecord(key: string): Promise<StoredCredentialRecord | undefined> { return await this.#api().readRecord(key) }
  async modifyRecord(key: string, mutate: (current: StoredCredentialRecord | undefined) => Promise<StoredCredentialRecord | undefined>): Promise<void> {
    await this.#api().modifyRecord(key, mutate)
  }
  async deleteRecord(key: string): Promise<void> { await this.#api().deleteRecord(key) }
  async readReference(ref: string): Promise<string | undefined> {
    const service = this.#service as { resolve?: (ref: string) => Promise<{ value: string; source: string } | undefined> } | undefined
    if (service !== undefined && typeof service.resolve === 'function') return (await service.resolve(ref))?.value
    // No mounted credential provider: an explicitly named environment reference still resolves from
    // the launch environment. This is not a fallback for a record binding.
    return process.env[ref] || undefined
  }
  onRecordUpdated(listener: (key: string) => void): () => void {
    return this.#ctx.on('credentials/record-updated' as never, listener as never) as unknown as () => void
  }
  onReferenceUpdated(listener: (ref: string) => void): () => void {
    return this.#ctx.on('credentials/reference-updated' as never, listener as never) as unknown as () => void
  }
}

/** Used only in tests and embedded composition; behaves like a writable record store. */
export class MemoryCredentialStore implements CredentialStorePort {
  readonly records = new Map<string, StoredCredentialRecord>()
  readonly references = new Map<string, string>()
  #recordListeners = new Set<(key: string) => void>()
  #referenceListeners = new Set<(ref: string) => void>()
  async readRecord(key: string): Promise<StoredCredentialRecord | undefined> { return this.records.get(key) }
  async modifyRecord(key: string, mutate: (current: StoredCredentialRecord | undefined) => Promise<StoredCredentialRecord | undefined>): Promise<void> {
    const next = await mutate(this.records.get(key))
    if (next === undefined) return
    this.records.set(key, next)
    for (const listener of this.#recordListeners) listener(key)
  }
  async deleteRecord(key: string): Promise<void> {
    if (this.records.delete(key)) for (const listener of this.#recordListeners) listener(key)
  }
  async readReference(ref: string): Promise<string | undefined> { return this.references.get(ref) }
  onRecordUpdated(listener: (key: string) => void): () => void { this.#recordListeners.add(listener); return () => this.#recordListeners.delete(listener) }
  onReferenceUpdated(listener: (ref: string) => void): () => void { this.#referenceListeners.add(listener); return () => this.#referenceListeners.delete(listener) }
  touchReference(ref: string): void { for (const listener of this.#referenceListeners) listener(ref) }
}

export interface ResolvedSecrets {
  readonly values: Readonly<Record<string, string>>
  readonly fingerprint: string
}

/**
 * Process-local credential fingerprint used only for target equality and rotation detection.
 * The key never leaves the Host process, so a fingerprint cannot be used as an offline password
 * verifier even if an internal log or diagnostic accidentally includes it.
 */
const SECRET_FINGERPRINT_KEY = randomBytes(32)
export function secretFingerprint(values: Readonly<Record<string, string>>): string {
  const mac = createHmac('sha256', SECRET_FINGERPRINT_KEY)
  for (const key of Object.keys(values).sort()) mac.update(key).update('\0').update(values[key]!).update('\0')
  return mac.digest('hex')
}

/**
 * Resolves all declared slots. `requiredSlots` decides whether an absent value fails the operation.
 * The fingerprint is a process-keyed digest of presented slot/value pairs and is only kept in
 * memory. It is never a public generation identifier.
 */
export async function resolveSecrets(
  port: CredentialStorePort,
  connection: {
    readonly id: string
    readonly secretBindings: Readonly<Record<string, SecretBinding>>
    readonly credentialKeys?: Readonly<Record<string, string>>
  },
  slots: readonly { readonly key: string; readonly required: boolean }[],
  options: { readonly allowMissing?: boolean } = {},
): Promise<ResolvedSecrets> {
  const values: Record<string, string> = {}
  for (const slot of slots) {
    const binding = connection.secretBindings[slot.key]
    let value: string | undefined
    if (binding?.kind === 'record') {
      const record = await port.readRecord(credentialKeyFor(connection, slot.key))
      if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key.length > 0) value = record.key
    } else if (binding?.kind === 'env') {
      value = await port.readReference(binding.ref)
      if (value !== undefined && value.length === 0) value = undefined
    }
    if (value === undefined) {
      if (slot.required && options.allowMissing !== true) {
        throw new DomainError('database/secret-missing', `Secret slot "${slot.key}" is not configured.`, { slot: slot.key })
      }
      continue
    }
    values[slot.key] = value
  }
  return { values, fingerprint: secretFingerprint(values) }
}

export async function secretStatuses(
  port: CredentialStorePort,
  connection: {
    readonly id: string
    readonly secretBindings: Readonly<Record<string, SecretBinding>>
    readonly credentialKeys?: Readonly<Record<string, string>>
  },
  slots: readonly { readonly key: string; readonly required: boolean }[],
): Promise<SecretStatus[]> {
  const statuses: SecretStatus[] = []
  for (const slot of slots) {
    const binding = connection.secretBindings[slot.key]
    try {
      if (binding?.kind === 'record') {
          const record = await port.readRecord(credentialKeyFor(connection, slot.key))
        const configured = record?.kind === 'api-key' && typeof record.key === 'string' && record.key.length > 0
        statuses.push({ slot: slot.key, configured, source: configured ? 'record' : 'missing', writable: true })
      } else if (binding?.kind === 'env') {
        const value = await port.readReference(binding.ref)
        const configured = value !== undefined && value.length > 0
        statuses.push({ slot: slot.key, configured, source: configured ? 'env' : 'missing', writable: false })
      } else {
        statuses.push({ slot: slot.key, configured: false, source: 'missing', writable: true })
      }
    } catch {
      statuses.push({ slot: slot.key, configured: false, source: 'missing', writable: false })
    }
  }
  return statuses
}

export async function setSecretRecord(port: CredentialStorePort, key: string, value: string): Promise<void> {
  if (value.length === 0) throw new DomainError('database/bad-request', 'A secret value cannot be empty.')
  await port.modifyRecord(key, async () => ({ kind: 'api-key', key: value }))
}

export async function deleteSecretRecord(port: CredentialStorePort, key: string): Promise<void> { await port.deleteRecord(key) }
