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
import { DomainError, errorMessage } from './errors.ts'
import type { DeadlineHandle } from './runtime/deadline.ts'
import { EventJournal, type EventJournalLimits } from './runtime/event-journal.ts'
import type { RuntimeEnvironment } from './runtime/environment.ts'
import type { DurableOutbox } from './storage/outbox.ts'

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

/** Runtime-facing publisher used instead of direct terminal hooks. */
export interface TerminalSink {
  publishRunTerminal(snapshot: RunSnapshot): void
  publishTaskTerminal(task: TaskView): void
  publishCatalogInvalidated(connectionId: string): Promise<void>
}

/** Explicit commit barrier for control-plane commands whose RPC must not return before invalidation. */
export interface TerminalBarrier {
  drain(): Promise<void>
}

export interface TerminalProcessorMetrics {
  readonly pendingControl: number
  readonly pendingWorkspace: number
  readonly delivered: number
  readonly failedAttempts: number
  readonly lastError?: string
}

interface Lane {
  readonly name: 'control' | 'workspace'
  peek(): { readonly seq: number; readonly attempts: number; readonly nextAttemptAt?: number } | undefined
  ack(seq: number): Promise<void>
  fail(seq: number, error: unknown, nextAttemptAt: number): Promise<void>
  subscribe(listener: () => void): () => void
  flush(): Promise<void>
  handle(event: unknown): Promise<ControlInvalidationEvent>
}

export class TerminalProcessor implements TerminalSink, TerminalBarrier {
  readonly #handlers: TerminalHandlers
  readonly #environment: RuntimeEnvironment
  readonly #logger: RuntimeEnvironment['logger']
  readonly #outbox: DurableOutbox<ControlStateRecord, ControlOutboxRecord>
  readonly #workspaceOutbox: DurableOutbox<WorkspaceStateRecord, WorkspaceOutboxRecord>
  readonly #journal: EventJournal<ControlInvalidationEvent>
  readonly #maxJournalEntries: number
  readonly #lanes: readonly Lane[]
  readonly #unsubscribe: (() => void)[] = []
  #active?: Promise<void>
  #retryTimer?: DeadlineHandle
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
  }) {
    this.#outbox = options.control
    this.#workspaceOutbox = options.workspace
    this.#handlers = options.handlers
    this.#environment = options.environment
    this.#logger = options.environment.logger
    this.#journal = new EventJournal(() => this.#environment.clock.now())
    this.#maxJournalEntries = options.maxJournalEntries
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

  publishRunTerminal(snapshot: RunSnapshot): void {
    this.#publish({ type: 'run.terminal', snapshot })
  }

  publishTaskTerminal(task: TaskView): void {
    this.#publish({ type: 'task.terminal', task })
  }

  async publishCatalogInvalidated(connectionId: string): Promise<void> {
    if (this.#closed || this.#closing) return
    await this.#outbox.append({ type: 'catalog.invalidated', connectionId })
    await this.drain()
  }

  publishCredentialChanged(subject: string, reference: boolean): void {
    this.#publish({ type: 'credential.changed', subject, reference })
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
      await Promise.allSettled([this.#outbox.flush(), this.#workspaceOutbox.flush()])
      await this.drain()
      this.#closed = true
      for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe()
      this.#journal.close()
    })()
    return this.#shutdown
  }

  async #drain(): Promise<void> {
    while (!this.#closed) {
      const now = this.#environment.clock.now()
      let progressed = false
      for (const lane of this.#lanes) {
        const head = lane.peek()
        if (head === undefined || (head.nextAttemptAt !== undefined && head.nextAttemptAt > now)) continue
        try {
          const event = await lane.handle(await this.#eventFor(lane, head.seq))
          await lane.ack(head.seq)
          this.#delivered += 1
          this.#lastError = undefined
          this.#journal.append(
            (seq, at) => ({ ...event, seq, at }),
            this.#journalLimits(),
          )
          progressed = true
        } catch (error) {
          this.#failedAttempts += 1
          this.#lastError = errorMessage(error)
          const delay = Math.min(30_000, 250 * 2 ** Math.min(7, head.attempts))
          await lane.fail(head.seq, error, now + delay)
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
        await this.#handlers.runTerminal(event.snapshot)
        return { seq: 0, at: 0, kind: 'run', id: event.snapshot.runId }
      case 'task.terminal':
        await this.#handlers.taskTerminal(event.task)
        return { seq: 0, at: 0, kind: 'task', id: event.task.id }
    }
  }

  async #handleWorkspace(event: WorkspaceOutboxEvent): Promise<ControlInvalidationEvent> {
    await this.#handlers.workspaceChanged(event.documentRevision, event.preferencesRevision)
    return {
      seq: 0, at: 0, kind: 'workspace',
      ...(event.preferencesRevision === undefined ? {} : { revision: event.preferencesRevision }),
    }
  }

  #journalLimits(): EventJournalLimits<ControlInvalidationEvent> {
    return {
      maxEntries: this.#maxJournalEntries,
      ttlMs: 5 * 60_000,
    }
  }

  #scheduleRetry(delayMs: number): void {
    if (this.#closed || this.#retryTimer !== undefined) return
    this.#retryTimer = this.#environment.scheduler.setTimeout(() => {
      this.#retryTimer = undefined
      this.wake()
    }, delayMs)
  }

  #publish(event: ControlOutboxEvent): void {
    if (this.#closed) return
    void this.#outbox.append(event).catch((error) => {
      this.#logger.error?.(`db.outbox.publish-failed: ${errorMessage(error)}`)
    })
  }
}
