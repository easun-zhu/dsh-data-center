import test from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { DatabaseRemoteBase } from '../packages/data-center/src/host/remote/base.ts'
import type { RemoteRoutes } from '../packages/data-center/src/host/remote/routes.ts'

/**
 * cordis 4 hands every Service method a shadow Proxy as `this` (createShadowMethod in @deepseek-ai/cordis):
 * a method fetched through a context runs with the caller's context overlaid, so `this` is a Proxy over the
 * service instance. A `#private` member access inside such a method fails V8's brand check and every RPC
 * from the workbench fails with "Receiver must be an instance of class anonymous".
 */
class Probe extends DatabaseRemoteBase {
  listDrivers(): Promise<unknown> { return this.unaryRoute('listDrivers', []) }
}

function serviceThroughShadow(principal: Record<string, string> = { kind: 'owner' }) {
  const audit: unknown[] = []
  const routes = {
    listDrivers: async () => ({ apiVersion: 1, packs: [] }),
    shutdown: async () => {},
    kernel: { audit: { append: async (record: unknown) => { audit.push(record) } } },
  } as unknown as RemoteRoutes
  const ctx = { invocation: { peer: { principal } } } as unknown as Context
  const service = Object.assign(Object.create(Probe.prototype), { ctx, routes: Promise.resolve(routes) }) as Probe
  return { service, shadow: new Proxy(service, {}) as Probe, audit }
}

test('a Remote route completes when cordis calls it with a shadow Proxy as `this`', async () => {
  const { shadow, audit } = serviceThroughShadow()
  const view = await shadow.listDrivers()
  assert.deepEqual(view, { apiVersion: 1, packs: [] })
  assert.deepEqual(audit, [], 'listDrivers declares no audit record')
})

test('the same route still works on the raw service instance', async () => {
  const { service } = serviceThroughShadow()
  assert.deepEqual(await service.listDrivers(), { apiVersion: 1, packs: [] })
})

test('only the owner peer may drive the Remote; any other principal is refused before a handler runs', async () => {
  const { shadow } = serviceThroughShadow({ kind: 'agent', id: 'a1' })
  await assert.rejects(() => shadow.listDrivers(), (error: { code?: string }) => error.code === 'database/permission-denied')
  const { shadow: anonymous } = serviceThroughShadow({})
  await assert.rejects(() => anonymous.listDrivers(), (error: { code?: string }) => error.code === 'database/permission-denied')
})
