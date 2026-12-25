import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'

test('live session lexical facts revalidate the planned risk before execution', async () => {
  const env = await createTestKernel()
  try {
    const runtime = env.driver.runtime
    const connect = runtime.connect.bind(runtime)
    runtime.connect = async (request) => {
      const session = await connect(request)
      // Simulate a session whose actual lexical rules are stricter than its static manifest
      // (the same shape as a live MySQL sql_mode changing the escape rules).
      Object.defineProperty(session, 'authoring', {
        configurable: true,
        value: { ...env.driver.contribution.manifest.products[0]!.authoring, lockingReadPatterns: ['\\bFOR\\s+UPDATE\\b'] },
      })
      return session
    }
    const saved = await env.kernel.connectionService.save({ name: 'lexical', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT * FROM t FOR UPDATE' }, { kind: 'user', id: 'u' })
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(terminal.terminal?.error?.code, 'database/approval-stale')
    assert.equal(env.driver.runtime.opened.at(-1)?.executed.some((request) => request.sql.includes('FOR UPDATE')), false, 'the reclassified statement never reached the driver')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a live sql_mode change re-splits the whole script and refuses a statement hidden by the old backslash rules', async () => {
  const env = await createTestKernel()
  try {
    const product = env.driver.contribution.manifest.products[0]!
    const standard = product.authoring
    const backslash = { ...standard, stringEscape: 'backslash' as const }
    // The manifest/precheck profile is the old backslash mode. The live session switches to
    // NO_BACKSLASH_ESCAPES after the first statement, exactly as a real MySQL server does.
    Object.defineProperty(product, 'authoring', { configurable: true, writable: true, value: backslash })
    let live: typeof standard = backslash as typeof standard
    const runtime = env.driver.runtime
    const connect = runtime.connect.bind(runtime)
    runtime.connect = async (request) => {
      const session = await connect(request)
      Object.defineProperty(session, 'authoring', { configurable: true, get: () => live })
      const probe = session.probe.bind(session)
      session.probe = async (signal) => {
        const result = await probe(signal)
        return { ...result, facts: { ...result.facts, stringEscapes: 'backslash' as const } }
      }
      const execute = session.execute.bind(session)
      session.execute = async (executeRequest) => {
        const outcome = await execute(executeRequest)
        if (executeRequest.sql.startsWith('SET sql_mode')) live = standard
        return outcome
      }
      return session
    }
    const saved = await env.kernel.connectionService.save({ name: 'dynamic-split', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const attack = String.raw`SET sql_mode='NO_BACKSLASH_ESCAPES';
SELECT 'safe\' ; DROP TABLE victim; -- '`
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: attack }, { kind: 'user', id: 'u' })
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(terminal.terminal?.error?.code, 'database/approval-stale')
    const executed = env.driver.runtime.opened.at(-1)?.executed ?? []
    assert.equal(executed.length, 1, 'only the mode-changing first statement ran; the script is checked again before the next')
    assert.equal(executed.some((request) => /DROP\s+TABLE/i.test(request.sql)), false, 'the statement hidden under the old mode never reached the driver')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})
