/**
 * Runtime-owned dependencies for time, scheduling, identifiers, randomness and capacity.
 * Production supplies system implementations once; tests can inject virtual time and id sequences.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { CapacityLedger } from './capacity-ledger.ts'
import { DeadlineScheduler, type RuntimeScheduler } from './deadline.ts'

export interface RuntimeLogger {
  info?(message: string): void
  warn?(message: string): void
  error?(message: string): void
  debug?(message: string): void
}

export interface RuntimeClock { now(): number }
export interface RuntimeIdSource { next(prefix: string): string }
export interface RuntimeRandom { uuid(): string; bytes(size: number): Uint8Array }

export interface RuntimeEnvironment {
  readonly clock: RuntimeClock
  readonly ids: RuntimeIdSource
  readonly random: RuntimeRandom
  readonly scheduler: RuntimeScheduler
  readonly capacity: CapacityLedger
  readonly logger: RuntimeLogger
  dispose(): void
}

export interface RuntimeEnvironmentOptions {
  readonly clock?: RuntimeClock
  readonly ids?: RuntimeIdSource
  readonly random?: RuntimeRandom
  readonly logger?: RuntimeLogger
}

export function createRuntimeEnvironment(options: RuntimeEnvironmentOptions = {}): RuntimeEnvironment {
  const random: RuntimeRandom = options.random ?? {
    uuid: randomUUID,
    bytes: (size) => randomBytes(size),
  }
  const ids = options.ids ?? { next: (prefix: string) => `${prefix}_${random.uuid()}` }
  const scheduler = new DeadlineScheduler()
  return {
    clock: options.clock ?? { now: Date.now },
    ids,
    random,
    scheduler,
    capacity: new CapacityLedger(),
    logger: options.logger ?? {},
    dispose: () => scheduler.dispose(),
  }
}
