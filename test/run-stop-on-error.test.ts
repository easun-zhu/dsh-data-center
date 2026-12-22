import test from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { DatabaseRemoteBase } from '../packages/data-center/src/host/remote/base.ts'
import type { RemoteRoutes } from '../packages/data-center/src/host/remote/routes.ts'
import type { ApiFunctions } from '../packages/data-center/src/shared/api.ts'
import { createTestKernel } from './helpers/kernel.ts'

const owner = { kind: 'user', id: 'u' } as const

class QueryRemote extends DatabaseRemoteBase {
  startRun(req: Parameters<ApiFunctions['startRun']>[0]): ReturnType<ApiFunctions['startRun']> {
    return this.unaryRoute('startRun', [req]) as ReturnType<ApiFunctions['startRun']>
  }
}

function queryRemote(env: Awaited<ReturnType<typeof createTestKernel>>): QueryRemote {
  const routes = {
    startRun: (caller: Parameters<typeof env.kernel.query.startRun>[1], req: Parameters<ApiFunctions['startRun']>[0]) =>
      env.kernel.query.startRun(req, caller),
    shutdown: async () => {},
    kernel: env.kernel,
  } as unknown as RemoteRoutes
  const ctx = { invocation: { peer: { principal: { kind: 'owner' } } } } as unknown as Context
  return Object.assign(Object.create(QueryRemote.prototype), { ctx, routes: Promise.resolve(routes) }) as QueryRemote
}

async function runToTerminal(env: Awaited<ReturnType<typeof createTestKernel>>, sql: string, stopOnError?: boolean) {
  const saved = await env.kernel.connectionService.save({ name: '脚本库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
  const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql, ...(stopOnError === undefined ? {} : { stopOnError }) }, owner)
  return env.kernel.supervisor.waitForTerminal(started.runId)
}

test('stopOnError: a failed statement ends the batch by default and skips the rest; false records it and runs on', async () => {
  const stopping = await createTestKernel({ behavior: { failOnExecuteCall: 1, failWithCode: '42601' } })
  try {
    const snapshot = await runToTerminal(stopping, 'SELECT ONE; SELECT MANY; SELECT ONE')
    assert.equal(snapshot.state, 'failed')
    assert.deepEqual(snapshot.statements.map((statement) => statement.status), ['failed', 'skipped', 'skipped'])
  } finally { await stopping.close() }

  const continuing = await createTestKernel({ behavior: { failOnExecuteCall: 1, failWithCode: '42601' } })
  try {
    const snapshot = await runToTerminal(continuing, 'SELECT ONE; SELECT MANY; SELECT ONE', false)
    assert.equal(snapshot.state, 'completed', 'a statement-level failure does not fail the batch when stopOnError is false')
    assert.deepEqual(snapshot.statements.map((statement) => statement.status), ['failed', 'completed', 'completed'])
    assert.equal(snapshot.statements[0]!.error?.code, 'database/driver')
    assert.equal(snapshot.resultIds.length, 2, 'the two successful statements produced results')
  } finally { await continuing.close() }
})

test('stopOnError never continues past a cancellation or a session-fatal failure', async () => {
  // A cancelled run (statement hangs, then is cancelled) must still end at the cancelled statement.
  const env = await createTestKernel({ behavior: { slowMs: 200, ignoreCancel: false } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '脚本库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW; SELECT ONE', stopOnError: false }, owner)
    await new Promise((resolve) => setTimeout(resolve, 20))
    env.kernel.query.cancel(started.runId)
    const snapshot = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(snapshot.state, 'cancelled')
    assert.deepEqual(snapshot.statements.map((statement) => statement.status), ['failed', 'skipped'])
    assert.equal(snapshot.statements[0]!.error?.code, 'database/cancelled')
  } finally { await env.close() }
})

test('Remote startRun validation preserves stopOnError:false through to the supervisor', async () => {
  const env = await createTestKernel({ behavior: { failOnExecuteCall: 1, failWithCode: '42601' } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '脚本库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await queryRemote(env).startRun({
      target: { connectionId: saved.id }, sql: 'SELECT ONE; SELECT MANY; SELECT ONE', stopOnError: false,
    })
    const snapshot = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(snapshot.state, 'completed')
    assert.deepEqual(snapshot.statements.map((statement) => statement.status), ['failed', 'completed', 'completed'])
  } finally { await env.close() }
})
