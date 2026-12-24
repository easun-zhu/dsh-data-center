/**
 * Server-session administration over a short-lived session lease. This is the Host handler of
 * the sessions feature slice: listing live server sessions and terminating one other session.
 * Catalog metadata never lives here and no catalog cache is touched.
 */
import type { CatalogListRequest, CatalogSessions, ServerSessionKillRequest } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import type { BrowseSessionPort } from '../runtime/browse-session-port.ts'
import type { SessionRuntimePort } from '../runtime/session-runtime-port.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import type { RuntimeEnvironment } from '../runtime/environment.ts'
import { withRuntimeDeadline } from './runtime-time.ts'

export class SessionAdminService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #connections: SessionRuntimePort
  readonly #sessions: BrowseSessionPort
  readonly #config: () => RuntimeConfig
  readonly #environment: RuntimeEnvironment

  constructor(
    resolver: ConnectionResolver, capabilities: CapabilityService, connections: SessionRuntimePort,
    sessions: BrowseSessionPort, config: () => RuntimeConfig, environment: RuntimeEnvironment,
  ) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#connections = connections
    this.#sessions = sessions; this.#config = config; this.#environment = environment
  }

  #timed<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return withRuntimeDeadline(
      this.#environment,
      Math.max(1_000, Math.min(this.#config().query.statementTimeoutMs, 60_000)),
      work,
    )
  }

  /** Live server-side sessions for the v2 target. Read-only listing never outlives this short lease. */
  async listServerSessions(request: CatalogListRequest): Promise<CatalogSessions> {
    const definition = await this.#resolver.resolve(request.target)
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.sessions.list)
    return this.#sessions.browse(definition, async (session) => {
      const facet = session.sessions
      if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide session administration.', { featureId: FEATURE_SLICES.sessions.list, reason: 'unsupported' })
      return { items: await this.#timed((signal) => facet.list(signal)) }
    })
  }

  /** Kill one other server session. The current workbench connection is always refused, even if a driver would allow it. */
  async killServerSession(request: ServerSessionKillRequest): Promise<void> {
    const definition = await this.#resolver.resolve(request.target)
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.sessions.kill)
    if (definition.scope.access === 'read-only') throw new DomainError('database/permission-denied', 'This connection is read-only; it cannot end server sessions.')
    // Killing a session is an administration write, so it never borrows the warm browse pin.
    await this.#connections.withSession(
      definition, 'browse', { kind: 'user', id: 'server-sessions' },
      async (session) => {
        const facet = session.sessions
        if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide session administration.', { featureId: FEATURE_SLICES.sessions.kill, reason: 'unsupported' })
        const sessions = await this.#timed((signal) => facet.list(signal))
        if (sessions.some((candidate) => String(candidate.id) === String(request.sessionId) && candidate.self === true)) {
          throw new DomainError('database/permission-denied', 'The current workbench session cannot end itself.')
        }
        await this.#timed((signal) => facet.kill(request.sessionId, { mode: request.mode ?? 'terminate' }, signal))
      },
    )
  }
}
