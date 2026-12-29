import test from 'node:test'
import assert from 'node:assert/strict'
import { executeDisabledReason, planGate, targetBinding, targetProblem, targetProblemText } from '../packages/data-center/src/client/workbench/target-binding.ts'
import { missingRequiredNamespace } from '../packages/data-center/src/client/workbench/helpers.ts'
import type { ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionView, TargetSnapshot } from '../packages/data-center/src/shared/types.ts'

const connection = (id: string, revision: number): ConnectionView => ({
  id: id as ConnectionView['id'], name: id, driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral',
  revision, createdAt: 0, updatedAt: 0, driverInstalled: true,
})
const connections = [connection('a', 3), connection('b', 1)]
const tab = { id: 'tab-1', title: 'SQL 1', text: 'SELECT 1', createdAt: 0 }

test('target binding is bound only when the connection exists at the expected revision; missing and changed are reported, never replaced', () => {
  assert.deepEqual(targetBinding(undefined, connections), { kind: 'unbound' })
  assert.deepEqual(targetBinding({ connectionId: 'a', expectedRevision: 3 }, connections), { kind: 'bound', connection: connections[0] })
  // No expectedRevision (legacy target): usable as long as the connection exists.
  assert.equal(targetBinding({ connectionId: 'a' }, connections).kind, 'bound')
  const changed = targetBinding({ connectionId: 'a', expectedRevision: 2 }, connections)
  assert.equal(changed.kind, 'changed')
  assert.deepEqual(targetProblem(changed), 'changed')
  assert.match(targetProblemText(changed)!, /rev 3/)
  const missing = targetBinding({ connectionId: 'deleted', expectedRevision: 1 }, connections)
  assert.equal(missing.kind, 'missing')
  assert.equal(targetProblemText(missing), '目标已失效，请重绑')
  assert.equal(targetProblem(targetBinding(undefined, connections)), undefined)
})

test('execute gate explains every disabled state and never falls back to another connection', () => {
  const bound = targetBinding({ connectionId: 'a', expectedRevision: 3 }, connections)
  const stale = targetBinding({ connectionId: 'a', expectedRevision: 2 }, connections)
  const missing = targetBinding({ connectionId: 'zzz', expectedRevision: 1 }, connections)
  const ready = { running: false, queryBlocked: false }
  assert.equal(executeDisabledReason(tab, bound, ready), undefined)
  assert.match(executeDisabledReason(tab, stale, ready)!, /目标已变更.*请先把这个标签显式重绑/)
  assert.match(executeDisabledReason(tab, missing, ready)!, /目标已失效/)
  // A dead target wins over every other reason (running, capability).
  assert.match(executeDisabledReason(tab, missing, { running: true, queryBlocked: true })!, /目标已失效/)
  assert.match(executeDisabledReason(undefined, bound, ready)!, /绑定连接目标/)
  assert.match(executeDisabledReason(tab, targetBinding(undefined, connections), ready)!, /绑定连接目标/)
  assert.match(executeDisabledReason(tab, bound, { running: true, queryBlocked: false })!, /运行中的查询/)
  assert.equal(executeDisabledReason(tab, bound, { running: false, queryBlocked: true, queryReason: '服务器版本不支持' }), '服务器版本不支持')
  assert.equal(executeDisabledReason(tab, bound, ready, { supported: false, reason: '权限不足' }), '权限不足')
  assert.equal(executeDisabledReason(tab, bound, ready, { supported: false }), '当前目标不支持此操作。')
})

test('a required namespace that is neither picked on the tab nor configured on the connection is gated with a database hint', () => {
  const bound = targetBinding({ connectionId: 'a', expectedRevision: 3 }, connections)
  const mysqlManifest = { namespaces: [{ key: 'database', label: '数据库', required: true }] } as unknown as ProductManifest
  const schemaManifest = { namespaces: [{ key: 'schema', label: '模式' }] } as unknown as ProductManifest
  const bare = { ...connections[0]!, options: {} }
  const configured = { ...connections[0]!, options: { database: 'shop' } }
  assert.equal(missingRequiredNamespace({ connectionId: 'a', expectedRevision: 3 }, bare, mysqlManifest), true, 'MySQL without a database and without a picked namespace')
  assert.equal(missingRequiredNamespace({ connectionId: 'a', expectedRevision: 3, namespace: [] }, bare, mysqlManifest), true)
  assert.equal(missingRequiredNamespace({ connectionId: 'a', expectedRevision: 3, namespace: ['shop'] }, bare, mysqlManifest), false, 'the toolbar namespace pick satisfies the requirement')
  assert.equal(missingRequiredNamespace({ connectionId: 'a', expectedRevision: 3 }, configured, mysqlManifest), false, 'the configured database is the default namespace')
  assert.equal(missingRequiredNamespace({ connectionId: 'a', expectedRevision: 3 }, bare, schemaManifest), false, 'an optional schema level keeps the product default')

  const reason = executeDisabledReason(tab, bound, { running: false, queryBlocked: false, namespaceMissing: true })
  assert.match(reason!, /请先选择数据库.*数据库下拉框/)
  assert.equal(executeDisabledReason(tab, bound, { running: false, queryBlocked: false, namespaceMissing: false }), undefined)
})

test('plan gate defaults to estimated plans and disables actual plans with the probe reason', () => {
  const bound = targetBinding({ connectionId: 'a', expectedRevision: 3 }, connections)
  const ready = { running: false, queryBlocked: false }
  const snapshot = (features: Record<string, unknown>): TargetSnapshot => ({
    scope: { connectionId: 'a', connectionRevision: 3, driverId: 'drv', productId: 'prod', driverVersion: '1', namespace: [], access: 'read-write' },
    generationId: 'g1', connectionName: 'a', catalogEpoch: 1,
    capabilities: { driverId: 'drv', productId: 'prod', driverVersion: '1', serverVersion: '1', features },
  } as unknown as TargetSnapshot)
  const supported = snapshot({
    'query.execute': { state: 'supported' }, 'planner.estimated': { state: 'supported' }, 'planner.analyze': { state: 'supported' },
  })
  const estimated = planGate(supported, tab, bound, ready, false)
  assert.equal(estimated.disabled, undefined)
  assert.match(estimated.title, /估计执行计划/)
  const actual = planGate(supported, tab, bound, ready, true)
  assert.equal(actual.disabled, undefined)
  assert.match(actual.title, /只接受读/)

  const denied = snapshot({
    'query.execute': { state: 'supported' }, 'planner.estimated': { state: 'supported' },
    'planner.analyze': { state: 'unavailable', reason: 'privilege', message: 'Actual plans need readable V$ views' },
  })
  assert.equal(planGate(denied, tab, bound, ready, false).disabled, undefined)
  const deniedActual = planGate(denied, tab, bound, ready, true)
  assert.ok(deniedActual.disabled !== undefined)
  assert.match(deniedActual.title, /权限不足/)
  assert.match(deniedActual.title, /V\$ views/)

  const estimatedOnly = snapshot({
    'query.execute': { state: 'supported' }, 'planner.estimated': { state: 'supported' },
    'planner.analyze': { state: 'unavailable', reason: 'unsupported' },
  })
  assert.equal(planGate(estimatedOnly, tab, bound, ready, false).disabled, undefined)
  assert.match(planGate(estimatedOnly, tab, bound, ready, true).title, /只支持估计执行计划/)

  const unsupported = snapshot({ 'query.execute': { state: 'supported' }, 'planner.estimated': { state: 'unavailable', reason: 'unsupported' } })
  assert.ok(planGate(unsupported, tab, bound, ready, false).disabled !== undefined)
  assert.match(planGate(unsupported, tab, bound, ready, false).title, /不提供执行计划/)
  assert.equal(planGate(undefined, tab, bound, ready, false).disabled, '等待能力探测…')
  assert.match(planGate(supported, tab, bound, { running: true, queryBlocked: false }, true).disabled!, /运行中的查询/)
})
