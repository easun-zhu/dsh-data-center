/**
 * Ordered, recoverable processor for durable control-plane outbox records.
 *
 * Runtime terminals and domain mutations never call application side effects directly. They append
 * an outbox record first; this processor drains control and workspace lanes in sequence, removes a
 * record only after its handler succeeds, and retries failures with bounded backoff. Successful
 * deliveries also advance a replayable control invalidation journal for future UI subscriptions.
 */
import type {
  ControlInvalidationEvent, ControlOutboxEvent, ControlOutboxRecord, ControlStateRecord, RunSnapshot, TaskView, WorkspaceOutboxEvent,
  WorkspaceOutboxRecord, WorkspaceStateRecord,
} from '../shared/types.ts'
import { ZodError } from 'zod'
import { DomainError, errorMessage } from './errors.ts'
import type { DeadlineHandle } from './runtime/deadline.ts'
import { EventJournal, type EventJournalLimits } from './runtime/event-journal.ts'
import type { RuntimeEnvironment } from './runtime/environment.ts'
import type { DurableOutbox } from './storage/outbox.ts'
import { currentTraceId, runWithTraceId } from './observability/trace.ts'

export interface TerminalHandlers {
  connectionSaved(connectionId: string, obsoleteCredentialKeys: readonly string[]): Promise<void>
  connectionDeleted(connectionId: string, credentialKeys: readonly string[]): Promise<void>
  credentialChanged(subject: string, reference: boolean): Promise<void>
  bindingChanged(sessionId: string, revision: number): Promise<void>
  policyChanged(revision: number): Promise<void>
  catalogInvalidated(connectionId: string): Promise<void>
  workspaceChanged(documentRevision?: number, preferencesRevision?: number): Promise<void>
  runTerminal(snapshot: RunSnapshot): Promise<void>
  taskTerminal(task: TaskView): Promise<void>
}

/**
 * Runtime-facing publisher used instead of direct terminal hooks.
 *
 * `publishRunTerminal` / `publishTaskTerminal` / `publishCredentialChanged` resolve only once the
 * durable outbox record exists; a storage failure is retried on the injected scheduler and the
 * promise rejects only when the processor gives up during shutdown. Callers therefore never
 * observe a terminal that was not durably recorded.
 */
export interface TerminalSink {
  publishRunTerminal(snapshot: RunSnapshot): Promise<void>
  publishTaskTerminal(task: TaskView): Promise<void>
  publishCatalogInvalidated(connectionId: string): Promise<void>
}

/** Explicit commit barrier for control-plane commands whose RPC must not return before invalidation. */
export interface TerminalBarrier {
  drain(): Promise<void>
}

/** Live invalidation for the bounded in-memory warm-session list; it is not a durable domain record. */
export interface ConnectionSessionSink {
  publishConnectionSessionChanged(connectionId: string): void
}

export interface TerminalProcessorMetrics {
  readonly pendingControl: number
  readonly pendingWorkspace: number
  readonly pendingPublications: number
  readonly delivered: number
  readonly failedAttempts: number
  readonly lastError?: string
}

export interface TerminalPublicationPolicy {
  /** First retry delay after a failed outbox append; doubles per attempt. */
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  /** How long shutdown keeps retrying mandatory terminal publications before giving up. */
  readonly shutdownBudgetMs: number
}

export const DEFAULT_TERMINAL_PUBLICATION_POLICY: TerminalPublicationPolicy = {
  initialDelayMs: 50,
  maxDelayMs: 5_000,
  shutdownBudgetMs: 5_000,
}
export const DEFAULT_TERMINAL_HANDLER_TIMEOUT_MS = 30_000

interface Lane {
  readonly name: 'control' | 'workspace'
  peek(): { readonly seq: number; readonly attempts: number; readonly nextAttemptAt?: number } | undefined
  ack(seq: number): Promise<void>
  fail(seq: number, error: unknown, nextAttemptAt: number): Promise<void>
  subscribe(listener: () => void): () => void
  flush(): Promise<void>
  handle(event: unknown): Promise<ControlInvalidationEvent>
}

export class TerminalProcessor implements TerminalSink, TerminalBarrier, ConnectionSessionSink {
  readonly #handlers: TerminalHandlers
  readonly #environment: RuntimeEnvironment
  readonly #logger: RuntimeEnvironment['logger']
  readonly #outbox: DurableOutbox<ControlStateRecord, ControlOutboxRecord>
  readonly #workspaceOutbox: DurableOutbox<WorkspaceStateRecord, WorkspaceOutboxRecord>
  readonly #journal: EventJournal<ControlInvalidationEvent>
  readonly #maxJournalEntries: number
  readonly #publicationPolicy: TerminalPublicationPolicy
  readonly #handlerTimeoutMs: number
  readonly #lanes: readonly Lane[]
  readonly #unsubscribe: (() => void)[] = []
  readonly #publications = new Set<Promise<void>>()
  readonly #publicationAbandoned: Promise<void>
  #abandonPublications?: () => void
  #abandoned = false
  #active?: Promise<void>
  #retryTimer?: DeadlineHandle
  #retryAt = Number.POSITIVE_INFINITY
  #closed = false
  #closing = false
  #shutdown?: Promise<void>
  #delivered = 0
  #failedAttempts = 0
  #lastError?: string

  constructor(options: {
    readonly control: DurableOutbox<ControlStateRecord, ControlOutboxRecord>
    readonly workspace: DurableOutbox<WorkspaceStateRecord, WorkspaceOutboxRecord>
    readonly handlers: TerminalHandlers
    readonly environment: RuntimeEnvironment
    readonly maxJournalEntries: number
    readonly publicationPolicy?: TerminalPublicationPolicy
    readonly handlerTimeoutMs?: number
  }) {
    this.#outbox = options.control
    this.#workspaceOutbox = options.workspace
    this.#handlers = options.handlers
    this.#environment = options.environment
    this.#logger = options.environment.logger
    this.#journal = new EventJournal(() => this.#environment.clock.now())
    this.#maxJournalEntries = options.maxJournalEntries
    this.#publicationPolicy = options.publicationPolicy ?? DEFAULT_TERMINAL_PUBLICATION_POLICY
    this.#handlerTimeoutMs = Math.max(1, options.handlerTimeoutMs ?? DEFAULT_TERMINAL_HANDLER_TIMEOUT_MS)
    this.#publicationAbandoned = new Promise<void>((resolve) => { this.#abandonPublications = resolve })
    this.#lanes = [
      this.#controlLane(),
      this.#workspaceLane(options.workspace),
    ]
  }

  async start(): Promise<void> {
    if (this.#closed || this.#closing) throw new DomainError('database/shutdown', 'The terminal processor is shutting down.')
    for (const lane of this.#lanes) this.#unsubscribe.push(lane.subscribe(() => { this.wake() }))
    await this.drain()
  }

  drain(): Promise<void> {
    if (this.#active !== undefined) return this.#active
    const run = this.#drain().finally(() => {
      if (this.#active === run) this.#active = undefined
    })
    this.#active = run
    return run
  }

  wake(): void {
    if (this.#closed || this.#closing) return
    void this.drain().catch((error) => { this.#logger.error?.(`db.outbox.drain-failed: ${errorMessage(error)}`) })
  }

  publishRunTerminal(snapshot: RunSnapshot): Promise<void> {
    return this.#publishDurable(`run.terminal:${snapshot.runId}`, { type: 'run.terminal', snapshot })
  }

  publishTaskTerminal(task: TaskView): Promise<void> {
    return this.#publishDurable(`task.terminal:${task.id}`, { type: 'task.terminal', task })
  }

  async publishCatalogInvalidated(connectionId: string): Promise<void> {
    if (this.#closed || this.#closing) return
    await this.#publishDurable(`catalog.invalidated:${connectionId}`, { type: 'catalog.invalidated', connectionId })
  }

  /** In-memory signal that a warm connection pin appeared or disappeared; clients refresh their session view. */
  publishConnectionSessionChanged(connectionId: string): void {
    if (this.#closed || this.#closing) return
    this.#journal.append(
      (seq, at) => ({ seq, at, kind: 'connection' as const, id: connectionId }),
      this.#journalLimits(),
    )
  }

  publishCredentialChanged(subject: string, reference: boolean): Promise<void> {
    return this.#publishDurable(`credential.changed:${subject}`, { type: 'credential.changed', subject, reference })
  }

  status(afterSeq = 0): {
    readonly events: readonly ControlInvalidationEvent[]
    readonly minSeq: number
    readonly nextSeq: number
    readonly resyncRequired: boolean
  } {
    return this.#journal.read(afterSeq)
  }

  /**
   * Replayable invalidation stream: yields delivered control-plane side effects after `afterSeq`
   * and waits for new ones. Evicted positions surface as `database/events-resync-required`
   * with `{ minSeq }` so the caller can refresh its snapshot and resume from `minSeq - 1`.
   * The stream ends when the processor shuts down.
   */
  async *watch(afterSeq = 0, signal: AbortSignal): AsyncIterable<ControlInvalidationEvent> {
    let cursor = afterSeq
    let cleanup: (() => void) | undefined
    try {
      while (!signal.aborted) {
        const waiter = this.#journal.wait(signal)
        cleanup = waiter.cancel
        try {
          const snapshot = this.#journal.read(cursor)
          if (snapshot.resyncRequired) {
            throw new DomainError('database/events-resync-required', 'Some control invalidation events were evicted; refresh the current state and resume from minSeq - 1.', { minSeq: snapshot.minSeq })
          }
          if (snapshot.events.length > 0) {
            for (const event of snapshot.events) {
              cursor = event.seq
              yield event
              if (signal.aborted) return
            }
            continue
          }
          if (this.#closed || this.#closing) return
          await waiter.promise
        } finally {
          waiter.cancel()
          cleanup = undefined
        }
      }
    } finally { cleanup?.() }
  }

  metrics(): TerminalProcessorMetrics {
    return {
      pendingControl: this.#outbox.size(), pendingWorkspace: this.#workspaceOutbox.size(),
      pendingPublications: this.#publications.size,
      delivered: this.#delivered, failedAttempts: this.#failedAttempts,
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
    }
  }

  shutdown(): Promise<void> {
    if (this.#shutdown !== undefined) return this.#shutdown
    this.#closing = true
    this.#shutdown = (async () => {
      this.#retryTimer?.clear()
      this.#retryTimer = undefined
      this.#retryAt = Number.POSITIVE_INFINITY
      await this.#settlePublications()
      await Promise.allSettled([this.#outbox.flush(), this.#workspaceOutbox.flush()])
      await this.drain()
      this.#closed = true
      for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe()
      this.#journal.close()
    })()
    return this.#shutdown
  }

  /**
   * Give in-flight mandatory publications a bounded chance to become durable before the outbox
   * closes. Retry loops wake through the abandonment signal; the outer race still bounds shutdown
   * when the storage write itself hangs and cannot be interrupted.
   */
  async #settlePublications(): Promise<void> {
    const pending = [...this.#publications]
    if (pending.length > 0) {
      const budget = this.#publicationPolicy.shutdownBudgetMs
      const completed = await this.#environment.scheduler.race(Promise.allSettled(pending), budget, () => { this.#abandon() })
      if (!completed.ok) {
        this.#logger.error?.(`db.outbox.publish-shutdown-timeout: ${this.#publications.size} terminal publication(s) did not become durable within ${budget} ms`)
      }
    }
    this.#abandon()
  }

  #abandon(): void {
    if (this.#abandoned) return
    this.#abandoned = true
    this.#abandonPublications?.()
  }

  async #drain(): Promise<void> {
    while (!this.#closed) {
      const now = this.#environment.clock.now()
      let progressed = false
      for (const lane of this.#lanes) {
        const head = lane.peek()
        if (head === undefined || (head.nextAttemptAt !== undefined && head.nextAttemptAt > now)) continue
        try {
          const handled = await this.#environment.scheduler.race(
            lane.handle(await this.#eventFor(lane, head.seq)),
            this.#handlerTimeoutMs,
          )
          if (!handled.ok) {
            throw new DomainError('database/timeout', `Outbox handler "${lane.name}" exceeded ${this.#handlerTimeoutMs} ms.`)
          }
          const event = handled.value
          await lane.ack(head.seq)
          this.#delivered += 1
          this.#lastError = undefined
          this.#journal.append(
            (seq, at) => {
              const traceId = event.traceId ?? currentTraceId()
              return { ...event, seq, at, ...(traceId === undefined ? {} : { traceId }) }
            },
            this.#journalLimits(),
          )
          progressed = true
        } catch (error) {
          this.#failedAttempts += 1
          this.#lastError = errorMessage(error)
          const delay = Math.min(
            this.#publicationPolicy.maxDelayMs,
            this.#publicationPolicy.initialDelayMs * 2 ** Math.min(7, head.attempts),
          )
          try {
            await lane.fail(head.seq, error, now + delay)
          } catch (failError) {
            // The same storage outage that failed the handler can also reject recording the failed
            // attempt. Never let that escape and strand the lane: keep the record where it is and
            // retry the whole idempotent delivery after the backoff.
            this.#lastError = `${this.#lastError}; failed to persist retry metadata: ${errorMessage(failError)}`
            this.#logger.error?.(`db.outbox.fail-write-failed: lane=${lane.name} seq=${head.seq} error=${errorMessage(failError)}`)
          }
          this.#logger.warn?.(`db.outbox.handler-failed: lane=${lane.name} seq=${head.seq} error=${this.#lastError}`)
          this.#scheduleRetry(delay)
        }
      }
      if (!progressed) return
    }
  }

  async #eventFor(lane: Lane, seq: number): Promise<unknown> {
    if (lane.name === 'control') {
      const record = this.#outbox.peek()
      if (record?.seq !== seq) throw new DomainError('database/internal', 'Control outbox head changed during delivery.')
      return record.event
    }
    const record = this.#workspaceOutbox.peek()
    if (record?.seq !== seq) throw new DomainError('database/internal', 'Workspace outbox head changed during delivery.')
    return record.event
  }

  #controlLane(): Lane {
    return {
      name: 'control',
      peek: () => this.#outbox.peek(),
      ack: (seq) => this.#outbox.ack(seq),
      fail: (seq, error, nextAttemptAt) => this.#outbox.fail(seq, error, nextAttemptAt),
      subscribe: (listener) => this.#outbox.subscribe(() => listener()),
      flush: () => this.#outbox.flush(),
      handle: async (raw) => this.#handleControl(raw as ControlOutboxEvent),
    }
  }

  #workspaceLane(outbox: DurableOutbox<WorkspaceStateRecord, WorkspaceOutboxRecord>): Lane {
    return {
      name: 'workspace',
      peek: () => outbox.peek(),
      ack: (seq) => outbox.ack(seq),
      fail: (seq, error, nextAttemptAt) => outbox.fail(seq, error, nextAttemptAt),
      subscribe: (listener) => outbox.subscribe(() => listener()),
      flush: () => outbox.flush(),
      handle: async (raw) => this.#handleWorkspace(raw as WorkspaceOutboxEvent),
    }
  }

  async #handleControl(event: ControlOutboxEvent): Promise<ControlInvalidationEvent> {
    switch (event.type) {
      case 'connection.saved':
        await this.#handlers.connectionSaved(event.connectionId, event.obsoleteCredentialKeys)
        return { seq: 0, at: 0, kind: 'connection', id: event.connectionId, revision: event.revision }
      case 'connection.deleted':
        await this.#handlers.connectionDeleted(event.connectionId, event.credentialKeys)
        return { seq: 0, at: 0, kind: 'connection', id: event.connectionId }
      case 'credential.changed':
        await this.#handlers.credentialChanged(event.subject, event.reference)
        return { seq: 0, at: 0, kind: 'credential', id: event.subject }
      case 'binding.changed':
        await this.#handlers.bindingChanged(event.sessionId, event.revision)
        return { seq: 0, at: 0, kind: 'binding', id: event.sessionId, revision: event.revision }
      case 'policy.changed':
        await this.#handlers.policyChanged(event.revision)
        return { seq: 0, at: 0, kind: 'policy', id: 'default', revision: event.revision }
      case 'catalog.invalidated':
        await this.#handlers.catalogInvalidated(event.connectionId)
        return { seq: 0, at: 0, kind: 'catalog', id: event.connectionId }
      case 'run.terminal':
        await runWithTraceId(event.snapshot.traceId, () => this.#handlers.runTerminal(event.snapshot))
        return { seq: 0, at: 0, kind: 'run', id: event.snapshot.runId, traceId: event.snapshot.traceId }
      case 'task.terminal':
        await runWithTraceId(event.task.traceId, () => this.#handlers.taskTerminal(event.task))
        return { seq: 0, at: 0, kind: 'task', id: event.task.id, traceId: event.task.traceId }
    }
  }

  async #handleWorkspace(event: WorkspaceOutboxEvent): Promise<ControlInvalidationEvent> {
    await this.#handlers.workspaceChanged(event.documentRevision, event.preferencesRevision)
    const traceId = currentTraceId()
    return {
      seq: 0, at: 0, kind: 'workspace',
      ...(event.preferencesRevision === undefined ? {} : { revision: event.preferencesRevision }),
      ...(traceId === undefined ? {} : { traceId }),
    }
  }

  #journalLimits(): EventJournalLimits<ControlInvalidationEvent> {
    return {
      maxEntries: this.#maxJournalEntries,
      ttlMs: 5 * 60_000,
    }
  }

  #scheduleRetry(delayMs: number): void {
    if (this.#closed) return
    const dueAt = this.#environment.clock.now() + delayMs
    if (this.#retryTimer !== undefined && this.#retryAt <= dueAt) return
    this.#retryTimer?.clear()
    this.#retryAt = dueAt
    this.#retryTimer = this.#environment.scheduler.setTimeout(() => {
      this.#retryTimer = undefined
      this.#retryAt = Number.POSITIVE_INFINITY
      this.wake()
    }, delayMs)
  }

  /**
   * Mandatory terminal fact: the returned promise resolves only once the outbox record is durable.
   * Transient storage failures retry with exponential backoff on the injected scheduler; when the
   * processor abandons the wait during shutdown the promise rejects instead of reporting success.
   */
  #publishDurable(label: string, event: ControlOutboxEvent): Promise<void> {
    if (this.#abandoned || this.#closed) {
      return Promise.reject(new DomainError('database/shutdown', `Terminal event "${label}" cannot be recorded after the terminal processor shut down.`))
    }
    const publication = this.#appendWithRetry(label, event)
    this.#publications.add(publication)
    const release = (): void => { this.#publications.delete(publication) }
    void publication.then(release, release)
    return publication
  }

  async #appendWithRetry(label: string, event: ControlOutboxEvent): Promise<void> {
    let attempt = 0
    for (;;) {
      if (this.#abandoned) throw new DomainError('database/shutdown', `Terminal event "${label}" could not be recorded before shutdown.`)
      try {
        await this.#outbox.append(event)
        this.wake()
        return
      } catch (error) {
        if (this.#abandoned) {
          throw new DomainError('database/shutdown', `Terminal event "${label}" could not be recorded before shutdown: ${errorMessage(error)}`)
        }
        // A schema rejection is a defect in the event shape, not a transient storage failure;
        // retrying would spin forever on the same invalid record.
        if (error instanceof ZodError) {
          const detail = error.issues.slice(0, 4).map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
          this.#logger.error?.(`db.outbox.publish-invalid: ${label} ${detail}`)
          throw error
        }
        attempt += 1
        const delay = Math.min(this.#publicationPolicy.maxDelayMs, this.#publicationPolicy.initialDelayMs * 2 ** Math.min(8, attempt - 1))
        this.#logger.warn?.(`db.outbox.publish-retry: ${label} attempt=${attempt} in=${delay}ms error=${errorMessage(error)}`)
        await this.#retryDelay(delay)
      }
    }
  }

  /** Sleeps on the injected scheduler; shutdown abandons the wait without leaving a timer behind. */
  async #retryDelay(delayMs: number): Promise<void> {
    if (this.#abandoned) return
    let timer: DeadlineHandle | undefined
    await Promise.race([
      new Promise<void>((resolve) => { timer = this.#environment.scheduler.setTimeout(() => { resolve() }, delayMs) }),
      this.#publicationAbandoned,
    ])
    timer?.clear()
  }
}
