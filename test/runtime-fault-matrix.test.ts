import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_RUNTIME_CONFIG, type RuntimeConfig } from '../packages/data-center/src/host/config.ts'
import { DomainError } from '../packages/data-center/src/host/errors.ts'
import type { ResolvedConnection } from '../packages/data-center/src/host/runtime/lease-table.ts'
import { SessionRuntime } from '../packages/data-center/src/host/runtime/session-runtime.ts'
import type { SessionOperations } from '../packages/data-center/src/host/runtime/session-operations.ts'
import { WorkScheduler } from '../packages/data-center/src/host/runtime/work-scheduler.ts'
import type { RuntimeLogger } from '../packages/data-center/src/host/runtime/environment.ts'
import { createFakeDriver, type FakeBehavior } from './helpers/fake-driver.ts'
import { VirtualClock, VirtualScheduler, createVirtualEnvironment } from './helpers/virtual-time.ts'

const owner = { kind: 'user', id: 'matrix' } as const
const abortSignal = (): AbortSignal => new AbortController().signal
const executeRequest = (sql: string, extra: Partial<{ maxRows: number; fetchSize: number; continuable: boolean }> = {}) => ({
  sql, maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: abortSignal(), ...extra,
})

const isProtocolFailure = (error: unknown): boolean => {
  const candidate = error as { code?: string; details?: { kind?: string } }
  return candidate.code === 'database/driver' && candidate.details?.kind === 'protocol'
}

interface ConfigPatch {
  readonly connections?: Partial<RuntimeConfig['connections']>
  readonly query?: Partial<RuntimeConfig['query']>
}

function createHarness(behavior: FakeBehavior = {}, patch: ConfigPatch = {}, logger: RuntimeLogger = {}) {
  const virtual = createVirtualEnvironment({ logger })
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    ...(patch.connections === undefined ? {} : { connections: { ...DEFAULT_RUNTIME_CONFIG.connections, ...patch.connections } }),
    ...(patch.query === undefined ? {} : { query: { ...DEFAULT_RUNTIME_CONFIG.query, ...patch.query } }),
  }
  const work = new WorkScheduler(virtual.environment.capacity, virtual.environment.scheduler)
  const sessions = new SessionRuntime(() => config, virtual.environment, work)
  const driver = createFakeDriver('fake', behavior)
  const definition: ResolvedConnection = {
    connectionId: 'conn-1', connectionName: 'virtual-db',
    scope: {
      connectionId: 'conn-1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '1.0.0',
      namespace: [], access: 'read-write',
    },
    options: {}, secrets: {}, secretFingerprint: 'fingerprint', manifest: driver.contribution.manifest.products[0]!,
    driverVersion: '1.0.0', runtime: driver.runtime,
  }
  return { virtual, config, work, sessions, driver, definition }
}

/* ------------------------------ schema violations ------------------------------ */

test('an execute outcome that violates the wire schema is a protocol failure and the session is destroyed', async () => {
  const h = createHarness({ invalidOutcome: true })
  try {
    const lease = await h.sessions.acquire(h.definition, 'ephemeral-run', owner)
    await assert.rejects(() => h.sessions.execute(lease, executeRequest('SELECT ONE')), isProtocolFailure)
    assert.equal(h.sessions.isBroken(lease), true)
    await assert.rejects(
      () => h.sessions.execute(lease, executeRequest('SELECT ONE')),
      (error: { code?: string; details?: { reason?: string } }) => error.code === 'database/driver' && error.details?.reason === 'session-broken',
      'the broken session is never reused',
    )
    await h.sessions.release(lease, 'released')
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('a continuation chunk that violates the wire schema is a protocol failure and breaks the lease', async () => {
  const h = createHarness({ invalidChunk: true, rows: 5 })
  try {
    const lease = await h.sessions.acquire(h.definition, 'ephemeral-run', owner)
    const first = await h.sessions.execute(lease, executeRequest('SELECT MANY', { maxRows: 1, fetchSize: 1, continuable: true }))
    assert.equal(first.results[0]!.kind === 'rows' && first.results[0]!.hasMore, true)
    await assert.rejects(
      () => h.sessions.use(lease, async (session) => await session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: abortSignal() })),
      isProtocolFailure,
    )
    assert.equal(h.sessions.isBroken(lease), true)
    await h.sessions.release(lease, 'destroyed')
    assert.equal(h.sessions.metrics().openSessions, 0)
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('a probe result that violates the wire schema is a protocol failure and releases the probe lease', async () => {
  const h = createHarness({ invalidProbe: true })
  try {
    await assert.rejects(() => h.sessions.probeDefinition(h.definition, owner, abortSignal(), 1_000), isProtocolFailure)
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('catalog and planner outputs are validated before they leave the runtime', async () => {
  const cases: readonly (readonly [FakeBehavior, (session: SessionOperations) => Promise<unknown>])[] = [
    [{ invalidCatalog: true }, (session: SessionOperations) => session.catalog!.namespaces(abortSignal())],
    [{ invalidPlan: true }, (session: SessionOperations) => session.planner!.explain('SELECT 1', { analyze: false, signal: abortSignal() })],
  ]
  for (const [behavior, call] of cases) {
    const h = createHarness(behavior)
    try {
      const lease = await h.sessions.acquire(h.definition, 'browse', owner)
      await assert.rejects(() => h.sessions.use(lease, call), isProtocolFailure)
      assert.equal(h.sessions.isBroken(lease), true)
      await h.sessions.release(lease, 'destroyed')
      assert.equal(h.sessions.metrics().openSessions, 0)
    } finally {
      await h.sessions.shutdown()
      h.virtual.environment.dispose()
    }
  }
})

/* ------------------------------ raw errors and broken classifiers ------------------------------ */

test('raw driver errors never escape: they become classified DomainErrors', async () => {
  const h = createHarness({ failWith: new Error('driver blew up') })
  try {
    const lease = await h.sessions.acquire(h.definition, 'ephemeral-run', owner)
    const error = await h.sessions.execute(lease, executeRequest('SELECT ONE')).then(() => undefined, (caught: unknown) => caught)
    assert.ok(error instanceof DomainError, 'the caller receives a DomainError, not the raw driver error')
    assert.equal(error.code, 'database/driver')
    assert.equal(error.details.kind, 'unknown')
    assert.match(error.message, /driver blew up/)
    assert.equal(h.sessions.isBroken(lease), false, 'an unknown error does not by itself prove the session is unusable')
    await h.sessions.release(lease, 'released')
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('a plain connect failure surfaces the classified driver error instead of target-stale', async () => {
  const h = createHarness({ connectError: Object.assign(new Error('access denied for user'), { code: '23505' }) })
  try {
    const error = await h.sessions.acquire(h.definition, 'ephemeral-run', owner).then(() => undefined, (caught: unknown) => caught as DomainError)
    assert.ok(error instanceof DomainError)
    assert.equal(error.code, 'database/driver')
    assert.equal(error.details.kind, 'constraint', 'the driver classifier decides the failure kind')
    assert.match(error.message, /access denied for user/)
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('a driver classifier that throws or returns a malformed DriverError degrades to unknown without leaking', async () => {
  for (const variant of ['throws', 'malformed'] as const) {
    const warnings: string[] = []
    const behavior: FakeBehavior = variant === 'throws'
      ? { classifyThrows: true, failWith: new Error('raw boom') }
      : { classifyMalformed: true, failWith: new Error('raw boom') }
    const h = createHarness(behavior, {}, { warn: (message: string) => { warnings.push(message) } })
    try {
      const lease = await h.sessions.acquire(h.definition, 'ephemeral-run', owner)
      const error = await h.sessions.execute(lease, executeRequest('SELECT ONE')).then(() => undefined, (caught: unknown) => caught as DomainError)
      assert.ok(error instanceof DomainError)
      assert.equal(error.code, 'database/driver')
      assert.equal(error.details.kind, 'unknown')
      assert.match(error.message, /raw boom/)
      const expected = variant === 'throws' ? 'db.driver.classify-failed' : 'db.driver.classify-invalid'
      assert.ok(warnings.some((line) => line.includes(expected)), `expected a ${expected} warning, got ${warnings.join(' | ')}`)
      await h.sessions.release(lease, 'released')
    } finally {
      await h.sessions.shutdown()
      h.virtual.environment.dispose()
    }
  }

  const h = createHarness({ connectError: new Error('dial raw boom'), classifyThrows: true })
  try {
    const error = await h.sessions.acquire(h.definition, 'ephemeral-run', owner).then(() => undefined, (caught: unknown) => caught as DomainError)
    assert.ok(error instanceof DomainError, 'connect failures use the same defensive classifier')
    assert.equal(error.code, 'database/driver')
    assert.equal(error.details.kind, 'unknown')
    assert.match(error.message, /dial raw boom/)
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

/* ------------------------------ virtual-time state machine ------------------------------ */

test('virtual scheduler fires timers in chronological order, honors cancellation and re-arms intervals', async () => {
  const clock = new VirtualClock(100)
  const scheduler = new VirtualScheduler(clock)
  const fired: string[] = []
  scheduler.setTimeout(() => fired.push(`a@${clock.now()}`), 30)
  const cancelled = scheduler.setTimeout(() => fired.push('cancelled'), 10)
  scheduler.setInterval(() => fired.push(`tick@${clock.now()}`), 15)
  cancelled.clear()
  await scheduler.advance(34)
  assert.equal(clock.now(), 134)
  assert.deepEqual(fired, ['tick@115', 'a@130', 'tick@130'])
  scheduler.dispose()
})

test('virtual time: a statement that never settles times out exactly at statement + grace + 2×close and destroys the lease', async () => {
  const h = createHarness({}, { connections: { closeTimeoutMs: 10 }, query: { statementTimeoutMs: 100, cancelGraceMs: 20 } })
  try {
    const lease = await h.sessions.acquire(h.definition, 'ephemeral-run', owner)
    let settled = false
    const pending = h.sessions.execute(lease, executeRequest('HANG')).then(
      () => { settled = true; return undefined },
      (error: unknown) => { settled = true; return error as DomainError },
    )
    await h.virtual.flush()
    const budget = 100 + 20 + 2 * 10
    await h.virtual.advance(budget - 1)
    assert.equal(settled, false, 'nothing fires one millisecond before the deadline')
    assert.equal(h.sessions.metrics().openSessions, 1)
    await h.virtual.advance(1)
    const error = await pending
    assert.equal(settled, true)
    assert.equal(h.virtual.clock.now(), budget)
    assert.equal(error?.code, 'database/timeout')
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('virtual time: a hanging facet call is bounded by its own operation timeout', async () => {
  const h = createHarness()
  try {
    const lease = await h.sessions.acquire(h.definition, 'browse', owner)
    let settled = false
    const pending = h.sessions.use(lease, () => new Promise<never>(() => undefined), { timeoutMs: 250 }).then(
      () => { settled = true; return undefined },
      (error: unknown) => { settled = true; return error as DomainError },
    )
    await h.virtual.flush()
    await h.virtual.advance(249)
    assert.equal(settled, false)
    await h.virtual.advance(1)
    const error = await pending
    assert.equal(error?.code, 'database/timeout')
    assert.equal(h.virtual.clock.now(), 250)
    assert.equal(h.sessions.isBroken(lease), true)
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('virtual time: a probe that never settles is aborted and bounded by the injected scheduler', async () => {
  const h = createHarness({ probeHangs: true })
  try {
    let settled = false
    const pending = h.sessions.probeDefinition(h.definition, owner, abortSignal(), 120).then(
      () => { settled = true; return undefined },
      (error: unknown) => { settled = true; return error as DomainError },
    )
    await h.virtual.flush()
    await h.virtual.advance(119)
    assert.equal(settled, false)
    await h.virtual.advance(1)
    const error = await pending
    assert.equal(error?.code, 'database/timeout')
    assert.equal(h.virtual.clock.now(), 120)
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('virtual time: a connect that never settles times out at connectTimeoutMs and leaks no reservation', async () => {
  const h = createHarness({ connectHangs: true }, { connections: { connectTimeoutMs: 300 } })
  try {
    let settled = false
    const pending = h.sessions.acquire(h.definition, 'ephemeral-run', owner).then(
      () => { settled = true; return undefined },
      (error: unknown) => { settled = true; return error as DomainError },
    )
    await h.virtual.flush()
    assert.equal(h.sessions.metrics().openingSessions, 1)
    await h.virtual.advance(299)
    assert.equal(settled, false)
    await h.virtual.advance(1)
    const error = await pending
    assert.equal(error?.code, 'database/timeout')
    assert.equal(h.virtual.clock.now(), 300)
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
  } finally {
    await h.sessions.shutdown()
    h.virtual.environment.dispose()
  }
})

test('virtual time: a close that never settles is abandoned at closeTimeoutMs and does not pin capacity', async () => {
  const h = createHarness({ closeHangs: true }, { connections: { closeTimeoutMs: 40 } })
  try {
    const lease = await h.sessions.acquire(h.definition, 'ephemeral-run', owner)
    let settled = false
    const pending = h.sessions.release(lease, 'released').then(() => { settled = true })
    await h.virtual.flush()
    await h.virtual.advance(39)
    assert.equal(settled, false)
    assert.equal(h.sessions.metrics().openSessions, 1)
    await h.virtual.advance(1)
    await pending
    assert.equal(h.virtual.clock.now(), 40)
    assert.equal(h.sessions.metrics().openSessions, 0)
    assert.equal(h.sessions.metrics().zombieSessions, 1)
    assert.deepEqual(h.virtual.environment.capacity.snapshot(), {})
    let shutdownDone = false
    const shutting = h.sessions.shutdown().then(() => { shutdownDone = true })
    await h.virtual.advance(1_000)
    await shutting
    assert.equal(shutdownDone, true, 'shutdown retries the zombie close under its bounded virtual deadline')
  } finally {
    h.virtual.environment.dispose()
  }
})
