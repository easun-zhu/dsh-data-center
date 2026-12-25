import type { ProbeResult } from '@dsh-data-center/driver-sdk/runtime'
import type { OwnerRef } from '../../shared/types.ts'
import type { LeaseKind, ResolvedConnection } from './lease-table.ts'
import type { SessionOperations } from './session-operations.ts'

/**
 * Application-facing session port. It owns acquisition and release; callers only describe work
 * against the controlled per-call operations object and never hold a lease or raw driver facet.
 */
export interface SessionRuntimePort {
  generationId(definition: ResolvedConnection): string
  withSession<T>(
    definition: ResolvedConnection,
    kind: LeaseKind,
    owner: OwnerRef,
    operation: (session: SessionOperations, signal: AbortSignal) => Promise<T>,
    /** `signal` is merged into every facet signal the operation passes on (see SessionRuntime.use). */
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<T>
  probeDefinition(definition: ResolvedConnection, owner: OwnerRef, signal: AbortSignal, timeoutMs: number): Promise<ProbeResult>
}
