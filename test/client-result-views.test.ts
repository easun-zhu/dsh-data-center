import test from 'node:test'
import assert from 'node:assert/strict'
import type { ReactNode } from 'react'
import { collectResultItems, createResultViewRegistry, parseResultViewId, resultViewId, type ResultViewContribution, type ResultViewContext, type ResultViewItem } from '../packages/data-center/src/client/workbench/resultViewRegistry.ts'
import { appendLog, emptyLog, logFindLast, logToArray } from '../packages/data-center/src/client/workbench/event-log.ts'
import type { RunEvent } from '../packages/data-center/src/shared/types.ts'

const ctx = { results: [], statements: [] } as unknown as ResultViewContext
const contribution = (kind: ResultViewContribution['kind'], order: number, item: ResultViewItem): ResultViewContribution => ({ kind, order, items: () => [item], render: (): ReactNode => null })

test('result view ids round-trip through the registry; unknown kinds are not result views', () => {
  const registry = createResultViewRegistry()
  const disposeTable = registry.register(contribution('result', 10, { kind: 'result', key: 'r-1', label: '结果 1', closeLabel: '关闭', dataKind: 'data' }))
  registry.register(contribution('plan', 20, { kind: 'plan', key: '17', label: '计划', closeLabel: '关闭', dataKind: 'plan' }))
  assert.equal(resultViewId('result', 'r-1'), 'result:r-1')
  assert.deepEqual(parseResultViewId(registry, 'result:r-1'), { kind: 'result', key: 'r-1' })
  assert.deepEqual(parseResultViewId(registry, 'plan:17'), { kind: 'plan', key: '17' })
  assert.equal(parseResultViewId(registry, 'messages'), undefined, 'a prefix-less id is not a registered view')
  assert.equal(parseResultViewId(registry, 'unknown:x'), undefined)
  assert.equal(parseResultViewId(registry, ':nope'), undefined)
  assert.deepEqual(registry.list().map((item) => item.kind), ['result', 'plan'])
  const items = collectResultItems(registry, ctx)
  assert.deepEqual(items.map((item) => item.key), ['r-1', '17'], 'items follow registry order')
  disposeTable()
  assert.equal(registry.has('result'), false)
  assert.equal(parseResultViewId(registry, 'result:r-1'), undefined)
  assert.equal(collectResultItems(registry, ctx).length, 1)
})

test('registering the same kind twice replaces the contribution and only the live one unregisters', () => {
  const registry = createResultViewRegistry()
  const first = contribution('messages', 1, { kind: 'messages', key: '', label: 'a', closeLabel: 'x', dataKind: 'messages' })
  const second = contribution('messages', 1, { kind: 'messages', key: '', label: 'b', closeLabel: 'x', dataKind: 'messages' })
  const disposeFirst = registry.register(first)
  registry.register(second)
  assert.equal(registry.get('messages'), second)
  disposeFirst()
  assert.equal(registry.get('messages'), second, 'a stale disposer never removes a newer contribution')
})

test('items that name a statement are interleaved by it; items without one keep registry order after them', () => {
  const registry = createResultViewRegistry()
  const item = (kind: ResultViewContribution['kind'], key: string, orderKey?: number): ResultViewItem => ({ kind, key, orderKey, label: key, closeLabel: 'x', dataKind: 'data' })
  registry.register({ kind: 'result', order: 10, items: () => [item('result', 'r1', 0), item('result', 'r2', 0), item('result', 'r3', 2)], render: () => null })
  registry.register({ kind: 'status', order: 15, items: () => [item('status', '1', 1)], render: () => null })
  registry.register({ kind: 'plan', order: 20, items: () => [item('plan', '99')], render: () => null })
  registry.register({ kind: 'messages', order: 30, items: () => [item('messages', '')], render: () => null })
  assert.deepEqual(collectResultItems(registry, ctx).map((entry) => `${entry.kind}:${entry.key}`), ['result:r1', 'result:r2', 'status:1', 'result:r3', 'plan:99', 'messages:'])
})

const event = (seq: number): RunEvent => ({ type: 'statement/started', seq, runId: 'run' as never, at: 0, traceId: 'tr_test_trace_0001', index: 0 })
const terminalEvent = (seq: number): RunEvent => ({ type: 'run/terminal', seq, runId: 'run' as never, at: 0, traceId: 'tr_test_trace_0001', state: 'completed', leaseDisposition: 'released', resultIds: [], statements: [] })

test('appending to the event log copies only the last chunk: earlier chunks keep their identity', () => {
  let log = emptyLog<RunEvent>()
  for (let seq = 0; seq < 128; seq += 1) log = appendLog(log, event(seq))
  assert.equal(log.length, 128)
  assert.equal(log.chunks.length, 1)
  const firstChunk = log.chunks[0]
  log = appendLog(log, event(128))
  assert.equal(log.chunks.length, 2)
  assert.equal(log.chunks[0], firstChunk, 'a full chunk is shared, not copied')
  const tail = log.chunks[1]
  log = appendLog(log, event(129))
  assert.equal(log.chunks[0], firstChunk)
  assert.notEqual(log.chunks[1], tail, 'only the last chunk is copied')
  assert.equal(log.chunks[1]!.length, 2)
  assert.equal(log.last?.seq, 129)
  assert.equal(logToArray(log).length, 130)
  assert.equal(logToArray(log)[0]?.seq, 0)
  log = appendLog(log, terminalEvent(130))
  assert.equal(logFindLast(log, (item) => item.type === 'run/terminal')?.seq, 130)
  assert.equal(logFindLast(log, (item) => item.type === 'run/queued'), undefined)
})
