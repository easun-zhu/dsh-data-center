/**
 * The single admission queue for interactive runs and background exports.
 *
 * A request may need several capacity pools (for example run worker + export task worker). All
 * pools are reserved atomically through the shared CapacityLedger. Queue groups are served
 * round-robin, so a full background group cannot starve an interactive run and vice versa.
 */
import { DomainError } from '../errors.ts'
import type { CapacityDemand, CapacityLedger } from './capacity-ledger.ts'
import type { DeadlineHandle, RuntimeScheduler } from './deadline.ts'

export type WorkState = 'queued' | 'running' | 'finished' | 'cancelled'
export type WorkDiscardReason = 'cancelled' | 'timeout' | 'shutdown'

export interface WorkRequest {
  readonly id: string
  readonly queueGroup: string
  readonly queueMax: number
  readonly waitTimeoutMs: number
  readonly demands: readonly CapacityDemand[]
  /** Keep capacity after start resolves; the owner must call finish(id) when its resource closes. */
  readonly manualCompletion?: boolean
  /** The returned promise defines completion; its result is ignored. */
  start(): void | Promise<void>
  /** Called exactly once when queued work is removed without ever starting. */
  discard(reason: WorkDiscardReason): void
}

export interface WorkHandle {
  readonly id: string
  readonly state: WorkState
  readonly cancel: () => boolean
}

interface InternalWork {
  readonly request: WorkRequest
  state: WorkState
  timer?: DeadlineHandle
  released: boolean
}

interface QueueGroup {
  readonly items: InternalWork[]
}

export interface WorkSchedulerMetrics {
  readonly running: number
  readonly queued: number
  /** Queue groups currently retained (empty groups are pruned so per-connection names cannot accumulate). */
  readonly groupCount: number
  readonly groups: Readonly<Record<string, number>>
}

export class WorkScheduler {
  readonly #ledger: CapacityLedger
  readonly #scheduler: RuntimeScheduler
  readonly #groups = new Map<string, QueueGroup>()
  readonly #running = new Map<string, InternalWork>()
  readonly #handles = new Map<string, WorkHandle>()
  #nextGroup = 0
  #closed = false

  constructor(ledger: CapacityLedger, scheduler: RuntimeScheduler) {
    this.#ledger = ledger
    this.#scheduler = scheduler
  }

  get closed(): boolean { return this.#closed }

  canSubmit(queueGroup: string, queueMax: number, demands: readonly CapacityDemand[]): boolean {
    if (this.#closed) return false
    return this.#ledger.fits(demands) || (this.#groups.get(queueGroup)?.items.length ?? 0) < queueMax
  }

  queued(group?: string): number {
    if (group !== undefined) return this.#groups.get(group)?.items.length ?? 0
    let total = 0
    for (const candidate of this.#groups.values()) total += candidate.items.length
    return total
  }

  metrics(): WorkSchedulerMetrics {
    return {
      running: this.#running.size, groupCount: this.#groups.size,
      queued: this.queued(),
      groups: Object.fromEntries([...this.#groups].filter(([, group]) => group.items.length > 0).map(([name, group]) => [name, group.items.length])),
    }
  }

  submit(request: WorkRequest): WorkHandle {
    if (this.#closed) throw new DomainError('database/shutdown', 'The work scheduler is shutting down.')
    if (!Number.isInteger(request.queueMax) || request.queueMax < 0) throw new RangeError('queueMax must be a non-negative integer.')
    if (!Number.isFinite(request.waitTimeoutMs) || request.waitTimeoutMs <= 0) throw new RangeError('waitTimeoutMs must be positive.')
    if (this.#handles.has(request.id)) throw new DomainError('database/internal', `Work "${request.id}" is already registered.`)
    const work: InternalWork = { request, state: 'queued', released: false }
    const handle: WorkHandle = {
      id: request.id,
      get state() { return work.state },
      cancel: () => this.cancel(request.id),
    }
    this.#handles.set(request.id, handle)
    if (this.#tryStart(work)) return handle
    // Only queued work needs a group row; work that started immediately must not leave one behind.
    const group = this.#group(request.queueGroup)
    if (group.items.length >= request.queueMax) {
      this.#handles.delete(request.id)
      this.#pruneEmptyGroups()
      throw new DomainError('database/busy', 'Too many active and queued work items.', {
        group: request.queueGroup, active: this.#runningInGroup(request.queueGroup), queued: group.items.length,
      })
    }
    group.items.push(work)
    work.timer = this.#scheduler.setTimeout(() => this.#timeout(work), request.waitTimeoutMs)
    return handle
  }

  /** Remove queued work only. Running work is cancelled by its owning run/task service. */
  cancel(id: string): boolean {
    const work = this.#find(id)
    if (work === undefined || work.state !== 'queued') return false
    const group = this.#groups.get(work.request.queueGroup)
    const index = group?.items.indexOf(work) ?? -1
    if (index >= 0) group!.items.splice(index, 1)
    this.#discard(work, 'cancelled')
    this.#pruneEmptyGroups()
    return true
  }

  /** Complete work that owns a retained capacity claim (for example a physical session lease). */
  finish(id: string): boolean {
    const work = this.#running.get(id)
    if (work === undefined || work.state !== 'running') return false
    this.#complete(work)
    return true
  }

  /** Discard every still-queued item; running work completes through its owner's shutdown path. */
  shutdown(): void {
    if (this.#closed) return
    this.#closed = true
    for (const group of this.#groups.values()) {
      for (const work of group.items.splice(0)) this.#discard(work, 'shutdown')
    }
    this.#groups.clear()
  }

  #group(name: string): QueueGroup {
    const existing = this.#groups.get(name)
    if (existing !== undefined) return existing
    const created: QueueGroup = { items: [] }
    this.#groups.set(name, created)
    return created
  }

  #find(id: string): InternalWork | undefined {
    const running = this.#running.get(id)
    if (running !== undefined) return running
    for (const group of this.#groups.values()) {
      const found = group.items.find((candidate) => candidate.request.id === id)
      if (found !== undefined) return found
    }
    return undefined
  }

  #runningInGroup(groupName: string): number {
    let count = 0
    for (const work of this.#running.values()) if (work.request.queueGroup === groupName) count += 1
    return count
  }

  #tryStart(work: InternalWork): boolean {
    if (!this.#ledger.reserve(`work:${work.request.id}`, work.request.demands)) return false
    work.state = 'running'
    work.timer?.clear()
    work.timer = undefined
    this.#running.set(work.request.id, work)
    try {
      // Invoke synchronously so a worker whose capacity is immediately available transitions to
      // running before submit() returns, while async owners still start their first await naturally.
      const completion = Promise.resolve(work.request.start())
      if (work.request.manualCompletion === true) void completion.catch(() => this.#complete(work))
      else void completion.finally(() => this.#complete(work)).catch(() => undefined)
    } catch {
      this.#complete(work)
    }
    return true
  }

  #complete(work: InternalWork): void {
    if (work.released) return
    work.released = true
    this.#running.delete(work.request.id)
    this.#ledger.release(`work:${work.request.id}`)
    work.state = 'finished'
    this.#pump()
    this.#forget(work.request.id)
  }

  #timeout(work: InternalWork): void {
    if (work.state !== 'queued') return
    const group = this.#groups.get(work.request.queueGroup)
    const index = group?.items.indexOf(work) ?? -1
    if (index >= 0) group!.items.splice(index, 1)
    this.#discard(work, 'timeout')
    this.#pruneEmptyGroups()
  }

  #discard(work: InternalWork, reason: WorkDiscardReason): void {
    work.timer?.clear()
    work.timer = undefined
    work.state = 'cancelled'
    work.released = true
    try { work.request.discard(reason) }
    finally { this.#forget(work.request.id) }
  }

  #forget(id: string): void {
    // A handle stays queryable through the owning manager only while it exists there. Removing it
    // here also makes duplicate IDs impossible after completion.
    this.#handles.delete(id)
  }

  /**
   * SessionRuntime queues leases per connection (`connection:<id>`). Those names are transient:
   * keeping an empty QueueGroup for every connection ever opened would grow without bound in a
   * long-lived host, so empty groups are dropped and recreated on demand.
   */
  #pruneEmptyGroups(): void {
    for (const [name, group] of this.#groups) {
      if (group.items.length === 0) this.#groups.delete(name)
    }
  }

  #pump(): void {
    if (this.#closed) return
    while (true) {
      this.#pruneEmptyGroups()
      const names = [...this.#groups.keys()]
      if (names.length === 0) return
      let progressed = false
      for (let offset = 0; offset < names.length; offset += 1) {
        const index = (this.#nextGroup + offset) % names.length
        const name = names[index]!
        const group = this.#groups.get(name)!
        while (group.items.length > 0 && group.items[0]!.state !== 'queued') group.items.shift()
        const candidate = group.items[0]
        if (candidate === undefined || !this.#tryStart(candidate)) continue
        group.items.shift()
        this.#nextGroup = names.length === 0 ? 0 : (index + 1) % names.length
        progressed = true
        break
      }
      if (!progressed) {
        this.#pruneEmptyGroups()
        return
      }
    }
  }
}
