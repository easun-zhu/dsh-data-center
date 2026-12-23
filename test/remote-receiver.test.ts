import test from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { createDatabaseApi } from '../packages/data-center/src/client/generated-api.ts'
import { DatabaseRemoteBase } from '../packages/data-center/src/host/remote/base.ts'
import type { RemoteRoutes } from '../packages/data-center/src/host/remote/routes.ts'
import type { ApiFunctions } from '../packages/data-center/src/shared/api.ts'

/**
 * cordis 4 hands every Service method a shadow Proxy as `this` (createShadowMethod in @deepseek-ai/cordis):
 * a method fetched through a context runs with the caller's context overlaid, so `this` is a Proxy over the
 * service instance. A `#private` member access inside such a method fails V8's brand check and every RPC
 * from the workbench fails with "Receiver must be an instance of class anonymous".
 */
class Probe extends DatabaseRemoteBase {
  listDrivers(): Promise<unknown> { return this.unaryRoute('listDrivers', []) }
}

class AuditProbe extends DatabaseRemoteBase {
  saveConnection(input: Parameters<ApiFunctions['saveConnection']>[0]): Promise<unknown> {
    return this.unaryRoute('saveConnection', [input])
  }
  explain(req: Parameters<ApiFunctions['explain']>[0]): Promise<unknown> {
    return this.unaryRoute('explain', [req])
  }
}

function serviceThroughShadow(principal: Record<string, string> = { kind: 'owner' }) {
  const audit: unknown[] = []
  const routes = {
    listDrivers: async () => ({ apiVersion: 2, packs: [] }),
    shutdown: async () => {},
    kernel: {
      environment: { clock: { now: () => 100 } },
      audit: { append: async (record: unknown) => { audit.push(record) } },
    },
  } as unknown as RemoteRoutes
  const ctx = { invocation: { peer: { principal } } } as unknown as Context
  const service = Object.assign(Object.create(Probe.prototype), { ctx, routes: Promise.resolve(routes) }) as Probe
  return { service, shadow: new Proxy(service, {}) as Probe, audit }
}

test('a Remote route completes when cordis calls it with a shadow Proxy as `this`', async () => {
  const { shadow, audit } = serviceThroughShadow()
  const view = await shadow.listDrivers()
  assert.deepEqual(view, { apiVersion: 2, packs: [] })
  assert.deepEqual(audit, [], 'listDrivers declares no audit record')
})

test('the same route still works on the raw service instance', async () => {
  const { service } = serviceThroughShadow()
  assert.deepEqual(await service.listDrivers(), { apiVersion: 2, packs: [] })
})

test('only the owner peer may drive the Remote; any other principal is refused before a handler runs', async () => {
  const { shadow } = serviceThroughShadow({ kind: 'agent', id: 'a1' })
  await assert.rejects(() => shadow.listDrivers(), (error: { code?: string }) => error.code === 'database/permission-denied')
  const { shadow: anonymous } = serviceThroughShadow({})
  await assert.rejects(() => anonymous.listDrivers(), (error: { code?: string }) => error.code === 'database/permission-denied')
})

test('audit detail keeps camelCase ids from nested targets and never records SQL, option bags or secrets', async () => {
  const audit: unknown[] = []
  const routes = {
    saveConnection: async () => { throw new Error('stub route failure') },
    explain: async () => { throw new Error('stub route failure') },
    shutdown: async () => {},
    kernel: {
      environment: { clock: { now: () => 100 } },
      audit: { append: async (record: unknown) => { audit.push(record) } },
    },
  } as unknown as RemoteRoutes
  const ctx = { invocation: { peer: { principal: { kind: 'owner' } } } } as unknown as Context
  const service = Object.assign(Object.create(AuditProbe.prototype), { ctx, routes: Promise.resolve(routes) }) as AuditProbe
  const shadow = new Proxy(service, {}) as AuditProbe

  const input = {
    id: 'conn_1', name: 'Production', driverId: 'fake', productId: 'fake', readOnly: false,
    options: { name: 'DO_NOT_LOG_OPTION_NAME', id: 'DO_NOT_LOG_OPTION_ID', host: 'DO_NOT_LOG_OPTION_HOST' },
    secrets: { password: 'DO_NOT_LOG_PASSWORD_VALUE' }, secretBindings: { password: { kind: 'record' as const } },
  } as unknown as Parameters<AuditProbe['saveConnection']>[0]
  await assert.rejects(() => shadow.saveConnection(input), (error: { code?: string }) => error.code === 'database/internal')
  assert.equal(audit.length, 1)
  const saved = audit[0] as { detail?: Record<string, unknown> }
  assert.equal(saved.detail?.['input.id'], 'conn_1')
  assert.equal(saved.detail?.['input.name'], 'Production')
  const savedText = JSON.stringify(saved.detail)
  for (const forbidden of ['DO_NOT_LOG_OPTION_NAME', 'DO_NOT_LOG_OPTION_ID', 'DO_NOT_LOG_OPTION_HOST', 'DO_NOT_LOG_PASSWORD_VALUE']) {
    assert.equal(savedText.includes(forbidden), false, forbidden)
  }

  const req = { target: { connectionId: 'conn_42' }, sql: 'SELECT DO_NOT_LOG_SQL_TEXT', analyze: true }
  await assert.rejects(() => shadow.explain(req), (error: { code?: string }) => error.code === 'database/internal')
  assert.equal(audit.length, 2)
  const explained = audit[1] as { detail?: Record<string, unknown> }
  assert.equal(explained.detail?.['req.target.connectionId'], 'conn_42')
  assert.equal(explained.detail?.['req.analyze'], true)
  assert.equal(JSON.stringify(explained.detail).includes('SELECT DO_NOT_LOG_SQL_TEXT'), false)
})

test('generated client always passes both positional arguments and accepts explicit undefined for omitted option values', async () => {
  const calls: unknown[][] = []
  const api = createDatabaseApi({
    $mount: async () => async () => {},
    database: {
      connectConnection: (...args: unknown[]) => { calls.push(args); return { ok: true, value: {} } },
      importConnections: (...args: unknown[]) => { calls.push(args); return { ok: true, value: { imported: [], skipped: [] } } },
    },
  })
  const file = { format: 'dsh-data-center/connections' as const, version: 3 as const, exportedAt: 0, connections: [] }
  const connectionId = 'c1' as Parameters<typeof api.connectConnection>[0]
  await api.connectConnection(connectionId, undefined)
  await api.importConnections(file, undefined)
  assert.deepEqual(calls, [[connectionId, undefined], [file, undefined]])

  // `undefined` is an explicit second argument now: omitting the slot is a compile error and the generated
  // client's runtime arity check rejects it before an RPC, matching the Host's positional dispatch contract.
  // @ts-expect-error connectConnection always takes both positional arguments
  await assert.rejects(async () => api.connectConnection(connectionId), (error: { code?: string }) => error.code === 'database/bad-request')
  // @ts-expect-error importConnections always takes both positional arguments
  await assert.rejects(async () => api.importConnections(file), (error: { code?: string }) => error.code === 'database/bad-request')
})
