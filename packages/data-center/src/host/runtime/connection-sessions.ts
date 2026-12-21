/**
 * Explicit "connect / disconnect" as a bounded, Host-owned warm browse session.
 *
 * This is deliberately not a pool. At most one pinned-browse lease exists per connection, and the
 * lease is only borrowed by short metadata reads. SQL runs, transactions, result cursors and tasks
 * keep their own dedicated leases. All pins live in memory, expire after browse.idleMs without real
 * use, and disappear with the plugin process.
 */
import type { ConnectionId } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionSessionView } from '../../shared/types.ts'
import type { RuntimeConfig } from '../config.ts'
import { DomainError } from '../errors.ts'
import type { ConnectionResolver } from '../application/connections.ts'
import { generationIdFor, type ConnectionManager, type Lease, type ResolvedConnection, type RuntimeLogger } from './connection-manager.ts'

interface PinState {
  readonly connectionId: string
  readonly definition: ResolvedConnection
  readonly lease: Lease
  readonly generationId: string
  readonly connectedAt: number
  lastUsedAt: number
  busy: number
  retiring?: Promise<void>
}

export interface BrowseCheckout {
  readonly lease: Lease
  readonly pinned: boolean
  /**
   * Return the lease to its owner. A raw driver failure classified disconnect/protocol/unknown
   * retires a pinned session rather than returning a possibly dirty session to reuse.
   */
  release(error?: unknown): Promise<void>
}

interface ConnectingAttempt {
  readonly epoch: number
  readonly promise: Promise<ConnectionSessionView>
}

type RetireReason = 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'

export class ConnectionSessions {
  readonly #resolver: ConnectionResolver
  readonly #connections: ConnectionManager
  readonly #config: () => RuntimeConfig
  readonly #logger: RuntimeLogger
  readonly #pins = new Map<string, PinState>()
  readonly #connecting = new Map<string, ConnectingAttempt>()
  readonly #epochs = new Map<string, number>()
  #closed = false

  constructor(resolver: ConnectionResolver, connections: ConnectionManager, config: () => RuntimeConfig, logger: RuntimeLogger = {}) {
    this.#resolver = resolver; this.#connections = connections; this.#config = config; this.#logger = logger
  }

  list(): ConnectionSessionView[] {
    return [...this.#pins.values()].map((pin) => this.#view(pin))
  }

  #view(pin: PinState): ConnectionSessionView {
    return {
      connectionId: pin.connectionId as ConnectionId, state: 'connected', generationId: pin.generationId,
      connectedAt: pin.connectedAt, lastUsedAt: pin.lastUsedAt,
      expiresAt: pin.lastUsedAt + this.#config().browse.idleMs, busy: pin.busy > 0,
    }
  }

  async connect(connectionId: string, expectedRevision?: number): Promise<ConnectionSessionView> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The database runtime is shutting down.')
    const epoch = this.#epoch(connectionId)
    const existingAttempt = this.#connecting.get(connectionId)
    if (existingAttempt !== undefined && existingAttempt.epoch === epoch) return existingAttempt.promise
    const attempt = (async (): Promise<ConnectionSessionView> => {
      const definition = await this.#resolver.resolve(expectedRevision === undefined ? { connectionId } : { connectionId, expectedRevision })
      if (this.#closed || epoch !== this.#epoch(connectionId)) throw new DomainError('database/cancelled', 'The connection was disconnected while it was opening.')
      const generationId = generationIdFor(definition)
      const existing = this.#pins.get(connectionId)
      if (existing !== undefined && existing.retiring === undefined && existing.generationId === generationId) {
        existing.lastUsedAt = Date.now()
        return this.#view(existing)
      }
      if (existing !== undefined) await this.#retire(existing, true, 'target-invalidated')
      return this.#startConnect(definition, connectionId, epoch, generationId)
    })()
    this.#connecting.set(connectionId, { epoch, promise: attempt })
    void attempt.finally(() => { if (this.#connecting.get(connectionId)?.promise === attempt) this.#connecting.delete(connectionId) }).catch(() => undefined)
    return attempt
  }

  async #startConnect(definition: ResolvedConnection, connectionId: string, epoch: number, generationId: string): Promise<ConnectionSessionView> {
    let lease: Lease | undefined
    try {
      lease = await this.#connections.acquire(definition, 'pinned-browse', { kind: 'user', id: 'connection-session' })
      if (this.#closed || epoch !== this.#epoch(connectionId)) {
        await this.#connections.release(lease, 'released').catch(() => undefined)
        throw new DomainError('database/cancelled', 'The connection was disconnected while it was opening.')
      }
      // Another attempt may have installed a pin while this dial was in flight. Never own two pins.
      const raced = this.#pins.get(connectionId)
      if (raced !== undefined && raced.retiring === undefined) {
        if (raced.generationId === generationId) {
          await this.#connections.release(lease, 'released').catch(() => undefined)
          raced.lastUsedAt = Date.now()
          return this.#view(raced)
        }
        await this.#retire(raced, true, 'target-invalidated')
      }
      await this.#makeRoom()
      const now = Date.now()
      const pin: PinState = { connectionId, definition, lease, generationId, connectedAt: now, lastUsedAt: now, busy: 0 }
      this.#pins.set(connectionId, pin)
      return this.#view(pin)
    } catch (error) {
      if (lease !== undefined && this.#pins.get(connectionId)?.lease !== lease) await this.#connections.release(lease, 'released').catch(() => undefined)
      throw error
    }
  }

  async #makeRoom(): Promise<void> {
    const max = this.#config().browse.maxPinned
    if (this.#pins.size < max) return
    const idle = [...this.#pins.values()].filter((pin) => pin.busy === 0 && pin.retiring === undefined).sort((left, right) => left.lastUsedAt - right.lastUsedAt)
    while (this.#pins.size >= max && idle.length > 0) {
      const victim = idle.shift()
      if (victim !== undefined) await this.#retire(victim, false)
    }
    if (this.#pins.size >= max) throw new DomainError('database/busy', 'The maximum number of idle retained connections is already in use.')
  }

  /** Use the warm session for a short browse operation when it is idle; otherwise use a dedicated ephemeral lease. */
  async checkout(definition: ResolvedConnection): Promise<BrowseCheckout> {
    const pin = this.#pins.get(definition.connectionId)
    if (pin !== undefined && pin.retiring === undefined && pin.busy === 0 && pin.generationId === generationIdFor(definition)) {
      pin.busy += 1
      pin.lastUsedAt = Date.now()
      this.#connections.setBusy(pin.lease, true)
      let done = false
      return {
        lease: pin.lease, pinned: true,
        release: async (error?: unknown): Promise<void> => {
          if (done) return
          done = true
          this.#connections.setBusy(pin.lease, false)
          pin.busy = Math.max(0, pin.busy - 1)
          pin.lastUsedAt = Date.now()
          if (error !== undefined && this.#shouldRetire(pin, error)) await this.#retire(pin, true, 'target-invalidated')
          else if (pin.retiring !== undefined) await pin.retiring
        },
      }
    }
    const lease = await this.#connections.acquire(definition, 'browse', { kind: 'user', id: 'catalog' })
    let done = false
    return {
      lease, pinned: false,
      release: async (error?: unknown): Promise<void> => {
        if (done) return
        done = true
        if (error !== undefined && this.#shouldRetireLease(lease, error)) await this.#connections.release(lease, 'destroyed').catch(() => undefined)
        else await this.#connections.release(lease, 'released').catch(() => undefined)
      },
    }
  }

  #shouldRetire(pin: PinState, error: unknown): boolean { return this.#shouldRetireLease(pin.lease, error) }
  #shouldRetireLease(lease: Lease, error: unknown): boolean {
    if (error instanceof DomainError) return false
    try {
      const kind = this.#connections.classifyError(lease, error).kind
      return kind === 'disconnect' || kind === 'protocol' || kind === 'unknown'
    } catch { return true }
  }

  #epoch(connectionId: string): number { return this.#epochs.get(connectionId) ?? 0 }

  async #retire(pin: PinState, force: boolean, reason: RetireReason = 'user'): Promise<void> {
    if (pin.retiring !== undefined) return pin.retiring
    if (this.#pins.get(pin.connectionId) === pin) this.#pins.delete(pin.connectionId)
    const closing = (async () => {
      if (force) await this.#connections.destroy(pin.lease, reason).catch((error) => { this.#logger.warn?.(`db.session.retire-failed: ${String(error)}`) })
      else await this.#connections.release(pin.lease, 'released').catch((error) => { this.#logger.warn?.(`db.session.release-failed: ${String(error)}`) })
    })()
    pin.retiring = closing
    await closing
  }

  /** A real metadata use or another active lease renews the idle deadline; polling status does not. */
  touch(connectionId: string): void {
    const pin = this.#pins.get(connectionId)
    if (pin !== undefined && pin.retiring === undefined) pin.lastUsedAt = Date.now()
  }

  async sweep(now = Date.now()): Promise<void> {
    for (const pin of [...this.#pins.values()]) {
      if (pin.retiring !== undefined) continue
      if (pin.busy > 0 || this.#connections.leaseCountForConnection(pin.connectionId) > 1) {
        pin.lastUsedAt = now
        continue
      }
      if (now - pin.lastUsedAt >= this.#config().browse.idleMs) await this.#retire(pin, false)
    }
  }

  /** Invalidation (connection edited/deleted, credentials changed, driver unload) always fences the warm session. */
  async invalidateConnection(connectionId: string, reason: RetireReason = 'target-invalidated'): Promise<void> {
    this.#epochs.set(connectionId, this.#epoch(connectionId) + 1)
    this.#connecting.delete(connectionId)
    const pin = this.#pins.get(connectionId)
    if (pin !== undefined) await this.#retire(pin, true, reason)
  }

  /** Explicit disconnect: only the warm session belongs here; Kernel cancels operation-owned resources separately. */
  async disconnect(connectionId: string): Promise<void> {
    await this.invalidateConnection(connectionId, 'user')
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const pins = [...this.#pins.values()]
    this.#connecting.clear()
    for (const pin of pins) await this.#retire(pin, true, 'shutdown')
  }
}
