/**
 * Explicit "connect / disconnect" as a bounded, Host-owned warm browse session.
 *
 * This is deliberately not a pool. At most one pinned-browse lease exists per connection, and the
 * lease is only borrowed by short metadata reads through `browse()`. SQL runs, transactions, result
 * cursors and tasks keep their own dedicated leases. All pins live in memory, expire after
 * browse.idleMs without real use, and disappear with the plugin process. Whether the pin is busy is
 * read from SessionRuntime's lease phase; no second busy flag exists here.
 */
import type { ConnectionId } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionSessionView } from '../../shared/types.ts'
import type { RuntimeConfig } from '../config.ts'
import { DomainError } from '../errors.ts'
import type { ConnectionResolver } from '../application/connections.ts'
import type { RuntimeEnvironment } from './environment.ts'
import type { Lease, ResolvedConnection } from './lease-table.ts'
import type { RuntimeLogger } from './environment.ts'
import type { SessionRuntime } from './session-runtime.ts'
import type { SessionOperations } from './session-operations.ts'
import type { BrowseSessionPort } from './browse-session-port.ts'
import type { ConnectionSessionSink } from '../terminal-processor.ts'

interface PinState {
  readonly connectionId: string
  readonly definition: ResolvedConnection
  readonly lease: Lease
  readonly generationId: string
  readonly connectedAt: number
  lastUsedAt: number
  retiring?: Promise<void>
}

interface ConnectingAttempt {
  readonly epoch: number
  readonly promise: Promise<ConnectionSessionView>
}

type RetireReason = 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'

/** A stale warm session may be replaced transparently for a read-only metadata operation. */
function isStaleWarmFailure(error: unknown): boolean {
  return error instanceof DomainError
    && (error.details.kind === 'disconnect' || error.details.kind === 'protocol' || error.details.reason === 'session-broken')
}

export class ConnectionSessions implements BrowseSessionPort {
  readonly #resolver: ConnectionResolver
  readonly #sessionRuntime: SessionRuntime
  readonly #terminals: ConnectionSessionSink
  readonly #config: () => RuntimeConfig
  readonly #logger: RuntimeLogger
  readonly #now: () => number
  readonly #pins = new Map<string, PinState>()
  readonly #connecting = new Map<string, ConnectingAttempt>()
  readonly #epochs = new Map<string, number>()
  #closed = false

  constructor(resolver: ConnectionResolver, sessionRuntime: SessionRuntime, terminals: ConnectionSessionSink, config: () => RuntimeConfig, environment: RuntimeEnvironment) {
    this.#resolver = resolver; this.#sessionRuntime = sessionRuntime; this.#config = config
    this.#terminals = terminals
    this.#logger = environment.logger
    this.#now = () => environment.clock.now()
  }

  list(): ConnectionSessionView[] {
    return [...this.#pins.values()].map((pin) => this.#view(pin))
  }

  #notifyChanged(connectionId: string): void {
    if (this.#closed) return
    this.#terminals.publishConnectionSessionChanged(connectionId)
  }

  /** In-memory bookkeeping sizes (diagnostics/tests): pins, in-flight dials and their invalidation epochs. */
  metrics(): { readonly pins: number; readonly connecting: number; readonly epochs: number } {
    return { pins: this.#pins.size, connecting: this.#connecting.size, epochs: this.#epochs.size }
  }

  #view(pin: PinState): ConnectionSessionView {
    return {
      connectionId: pin.connectionId as ConnectionId, state: 'connected', generationId: pin.generationId,
      connectedAt: pin.connectedAt, lastUsedAt: pin.lastUsedAt,
      expiresAt: pin.lastUsedAt + this.#config().browse.idleMs, busy: this.#sessionRuntime.isBusy(pin.lease),
    }
  }

  #idle(pin: PinState): boolean { return pin.retiring === undefined && !this.#sessionRuntime.isBusy(pin.lease) }

  async connect(connectionId: string, expectedRevision?: number): Promise<ConnectionSessionView> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The database runtime is shutting down.')
    const epoch = this.#epoch(connectionId)
    const existingAttempt = this.#connecting.get(connectionId)
    if (existingAttempt !== undefined && existingAttempt.epoch === epoch) return existingAttempt.promise
    const attempt = (async (): Promise<ConnectionSessionView> => {
      const definition = await this.#resolver.resolve(expectedRevision === undefined ? { connectionId } : { connectionId, expectedRevision })
      if (this.#closed || epoch !== this.#epoch(connectionId)) throw new DomainError('database/cancelled', 'The connection was disconnected while it was opening.')
      const generationId = this.#sessionRuntime.generationId(definition)
      const existing = this.#pins.get(connectionId)
      if (existing !== undefined && existing.generationId === generationId) {
        if (!this.#sessionRuntime.isBroken(existing.lease)) {
          if (this.#idle(existing)) existing.lastUsedAt = this.#now()
          return this.#view(existing)
        }
        // The JVM may still be alive while every JDBC Connection inside it is gone. Replace a
        // known-dead warm pin in this same connect gesture instead of reporting it as connected.
        await this.#retire(existing, true, 'target-invalidated')
      }
      else if (existing !== undefined) await this.#retire(existing, !this.#idle(existing), 'target-invalidated')
      return this.#startConnect(definition, connectionId, epoch, generationId)
    })()
    this.#connecting.set(connectionId, { epoch, promise: attempt })
    void attempt.finally(() => {
      if (this.#connecting.get(connectionId)?.promise === attempt) this.#connecting.delete(connectionId)
      // Invalidation detaches the old attempt from #connecting early; the settling attempt is what
      // makes the fenced epoch safe to forget once no pin or newer dial references it.
      this.#pruneEpoch(connectionId)
    }).catch(() => undefined)
    return attempt
  }

  async #startConnect(definition: ResolvedConnection, connectionId: string, epoch: number, generationId: string): Promise<ConnectionSessionView> {
    let lease: Lease | undefined
    try {
      lease = await this.#sessionRuntime.acquire(definition, 'pinned-browse', { kind: 'user', id: 'connection-session' })
      if (this.#closed || epoch !== this.#epoch(connectionId)) {
        await this.#sessionRuntime.release(lease, 'released').catch(() => undefined)
        throw new DomainError('database/cancelled', 'The connection was disconnected while it was opening.')
      }
      // Another attempt may have installed a pin while this dial was in flight. Never own two pins.
      const raced = this.#pins.get(connectionId)
      if (raced !== undefined && this.#idle(raced)) {
        if (raced.generationId === generationId) {
          await this.#sessionRuntime.release(lease, 'released').catch(() => undefined)
          raced.lastUsedAt = this.#now()
          return this.#view(raced)
        }
        await this.#retire(raced, true, 'target-invalidated')
      }
      await this.#makeRoom()
      const now = this.#now()
      const pin: PinState = { connectionId, definition, lease, generationId, connectedAt: now, lastUsedAt: now }
      this.#pins.set(connectionId, pin)
      this.#notifyChanged(connectionId)
      return this.#view(pin)
    } catch (error) {
      if (lease !== undefined && this.#pins.get(connectionId)?.lease !== lease) await this.#sessionRuntime.release(lease, 'released').catch(() => undefined)
      throw error
    }
  }

  async #makeRoom(): Promise<void> {
    const max = this.#config().browse.maxPinned
    if (this.#pins.size < max) return
    const idle = [...this.#pins.values()].filter((pin) => this.#idle(pin)).sort((left, right) => left.lastUsedAt - right.lastUsedAt)
    while (this.#pins.size >= max && idle.length > 0) {
      const victim = idle.shift()
      if (victim !== undefined) await this.#retire(victim, false)
    }
    if (this.#pins.size >= max) throw new DomainError('database/busy', 'The maximum number of idle retained connections is already in use.')
  }

  /**
   * Run one short metadata read on the warm pin when it is idle for this exact generation, otherwise
   * on a dedicated ephemeral lease. The read goes through SessionRuntime.use(), so the lease is
   * busy while it runs and a driver that reports the session gone retires the pin instead of
   * returning a possibly dirty session to reuse.
   */
  async browse<T>(definition: ResolvedConnection, work: (session: SessionOperations) => Promise<T>): Promise<T> {
    const pin = this.#pins.get(definition.connectionId)
    if (pin !== undefined && this.#idle(pin) && pin.generationId === this.#sessionRuntime.generationId(definition)) {
      if (this.#sessionRuntime.isBroken(pin.lease)) {
        await this.#retire(pin, true, 'target-invalidated')
      } else {
        pin.lastUsedAt = this.#now()
        try {
          return await this.#sessionRuntime.use(pin.lease, work)
        } catch (error) {
          if (!this.#sessionRuntime.isBroken(pin.lease)) throw error
          await this.#retire(pin, true, 'target-invalidated')
          // Metadata reads have no side effects. If the retained JDBC session died silently,
          // answer this first request from a fresh ephemeral lease instead of failing once.
          if (!isStaleWarmFailure(error)) throw error
        }
      }
    }
    const lease = await this.#sessionRuntime.acquire(definition, 'browse', { kind: 'user', id: 'catalog' })
    try {
      return await this.#sessionRuntime.use(lease, work)
    } finally {
      await this.#sessionRuntime.release(lease, this.#sessionRuntime.isBroken(lease) ? 'destroyed' : 'released').catch(() => undefined)
    }
  }

  #epoch(connectionId: string): number { return this.#epochs.get(connectionId) ?? 0 }

  /** Epochs only fence dials that are still in flight; once neither a pin nor a dial exists the entry is dropped. */
  #pruneEpoch(connectionId: string): void {
    if (!this.#pins.has(connectionId) && !this.#connecting.has(connectionId)) this.#epochs.delete(connectionId)
  }

  async #retire(pin: PinState, force: boolean, reason: RetireReason = 'user'): Promise<void> {
    if (pin.retiring !== undefined) return pin.retiring
    const removed = this.#pins.get(pin.connectionId) === pin
    if (removed) {
      this.#pins.delete(pin.connectionId)
      this.#notifyChanged(pin.connectionId)
    }
    const closing = (async () => {
      if (force) await this.#sessionRuntime.destroy(pin.lease, reason).catch((error) => { this.#logger.warn?.(`db.session.retire-failed: ${String(error)}`) })
      else await this.#sessionRuntime.release(pin.lease, 'released').catch((error) => { this.#logger.warn?.(`db.session.release-failed: ${String(error)}`) })
    })()
    pin.retiring = closing
    await closing
    this.#pruneEpoch(pin.connectionId)
  }

  async sweep(now = this.#now()): Promise<void> {
    for (const pin of [...this.#pins.values()]) {
      if (pin.retiring !== undefined) continue
      if (this.#sessionRuntime.isBroken(pin.lease)) {
        await this.#retire(pin, true, 'target-invalidated')
        continue
      }
      // A read in flight or another operation-owned lease on the connection renews the idle deadline.
      if (!this.#idle(pin) || this.#sessionRuntime.leaseCountForConnection(pin.connectionId) > 1) {
        pin.lastUsedAt = now
        continue
      }
      if (now - pin.lastUsedAt >= this.#config().browse.idleMs) await this.#retire(pin, false)
    }
  }

  /** Invalidation (connection edited/deleted, credentials changed, driver unload) always fences the warm session. */
  async invalidateConnection(connectionId: string, reason: RetireReason = 'target-invalidated'): Promise<void> {
    if (this.#pins.has(connectionId) || this.#connecting.has(connectionId)) this.#epochs.set(connectionId, this.#epoch(connectionId) + 1)
    else this.#epochs.delete(connectionId)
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
