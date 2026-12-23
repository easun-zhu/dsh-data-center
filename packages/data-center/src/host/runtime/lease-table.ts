/**
 * The single ledger of physical sessions. Every lease — from the moment capacity is reserved while
 * the session is still opening, until it is closed — is one row here. Counts per connection, per
 * generation and globally are derived views; no component keeps a parallel set of lease ids.
 */
import type { DriverSession, ProductManifest, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { JsonObject } from '@dsh-data-center/driver-sdk/wire'
import type { TargetScope } from '../../shared/types.ts'
import type { OwnerRef } from '../../shared/types.ts'

export type LeaseKind = 'ephemeral-run' | 'transaction' | 'result-feed' | 'browse' | 'pinned-browse' | 'probe' | 'task-run'
export type LeasePhase = 'opening' | 'idle' | 'busy' | 'releasing' | 'closed'
export type FenceReason = 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'

/** Public, stable handle. Its readonly fields are backed by the ledger row. */
export interface Lease {
  readonly id: string
  readonly generationId: string
  readonly scope: TargetScope
  readonly kind: LeaseKind
  readonly owner: OwnerRef
  readonly createdAt: number
  readonly lastUsedAt: number
  readonly phase: LeasePhase
  readonly fenced: boolean
}

export interface ResolvedConnection {
  readonly connectionId: string
  readonly connectionName: string
  readonly environment?: string
  readonly scope: TargetScope
  readonly options: JsonObject
  readonly secrets: Readonly<Record<string, string>>
  readonly secretFingerprint: string
  readonly manifest: ProductManifest
  readonly driverVersion: string
  readonly runtime: ProductRuntime
}

export interface Generation {
  readonly id: string
  readonly connectionId: string
  readonly driverId: string
  readonly scope: TargetScope
  readonly runtime: ProductRuntime
  readonly manifest: ProductManifest
  readonly definition: ResolvedConnection
  readonly createdAt: number
  state: 'active' | 'draining' | 'closed'
}

export interface LeaseState {
  readonly id: string
  readonly generation: Generation
  readonly kind: LeaseKind
  readonly owner: OwnerRef
  readonly createdAt: number
  readonly abort: AbortController
  /** Absent only while the lease is still opening (a capacity reservation). */
  session?: DriverSession
  lease?: Lease
  phase: LeasePhase
  fenced: boolean
  lastUsedAt: number
  broken: boolean
  closed: boolean
  closePromise?: Promise<void>
  cancelPromise?: Promise<void>
}

export class LeaseTable {
  readonly #byId = new Map<string, LeaseState>()

  add(state: LeaseState): void { this.#byId.set(state.id, state) }
  remove(id: string): LeaseState | undefined {
    const state = this.#byId.get(id)
    this.#byId.delete(id)
    return state
  }
  get(id: string): LeaseState | undefined { return this.#byId.get(id) }
  has(id: string): boolean { return this.#byId.has(id) }
  get size(): number { return this.#byId.size }
  all(): readonly LeaseState[] { return [...this.#byId.values()] }
  forConnection(connectionId: string): LeaseState[] { return this.all().filter((state) => state.generation.connectionId === connectionId) }
  forGeneration(generationId: string): LeaseState[] { return this.all().filter((state) => state.generation.id === generationId) }
  countForConnection(connectionId: string): number {
    let count = 0
    for (const state of this.#byId.values()) if (state.generation.connectionId === connectionId) count += 1
    return count
  }
  busyCount(): number {
    let count = 0
    for (const state of this.#byId.values()) if (state.phase === 'busy') count += 1
    return count
  }
}
