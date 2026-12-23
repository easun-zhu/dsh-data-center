import type { ResolvedConnection } from './lease-table.ts'
import type { SessionOperations } from './session-operations.ts'

/**
 * Application-facing entry for short metadata reads. The runtime borrows an idle pinned session
 * for the exact generation or opens a temporary lease; callers only receive the controlled
 * per-call operations object and never a lease or a raw driver facet.
 */
export interface BrowseSessionPort {
  browse<T>(definition: ResolvedConnection, work: (session: SessionOperations) => Promise<T>): Promise<T>
}
