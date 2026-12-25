/**
 * The error card's projection: every failure shape (a run's `RunFailure`, a `UiError` carrying the
 * Host's DomainError record) resolves to the same facts — classification, vendor code, SQLSTATE,
 * constraint / table / column / position / hint — so a constraint violation reads the same in the
 * result area, the statement overview and the table editor, and the vendor code never gets lost.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { errorCodesText, errorFactLines, errorFactsOf, errorHeadline, errorHint, errorKindClass, errorKindLabel } from '../packages/data-center/src/client/workbench/error-facts.ts'
import { failureUi } from '../packages/data-center/src/client/store/runStore.ts'

test('a run failure keeps its classification, vendor code, SQLSTATE and server facts', () => {
  const failure = {
    code: 'database/driver', message: `duplicate key value violates unique constraint "orders_pkey"`, kind: 'constraint' as const, driverCode: '23505', sqlState: '23505',
    details: { constraint: 'orders_pkey', table: 'orders', hint: 'Key (no)=(1) already exists.' },
  }
  const facts = errorFactsOf(failure)
  assert.deepEqual(facts, {
    code: 'database/driver', message: failure.message, kind: 'constraint', driverCode: '23505', sqlState: '23505',
    details: { constraint: 'orders_pkey', table: 'orders', hint: 'Key (no)=(1) already exists.' },
  })
  assert.equal(errorHeadline(facts!), `[database/driver] ${failure.message}`)
  assert.equal(errorCodesText(facts!), ' (23505) [23505]')
  assert.deepEqual(errorFactLines(facts!), ['约束：orders_pkey', '位置：orders'])
  assert.equal(errorHint(facts!), 'Key (no)=(1) already exists.')
  assert.equal(errorKindLabel(facts!.kind!), '约束冲突')
  assert.equal(errorKindClass(facts!.kind), 'data', 'a constraint violation is a data refusal: same style as a data error')
})

test('a UiError carrying the Host DomainError record is unwrapped once; its trace id stays', () => {
  const uiError = {
    code: 'database/driver', message: 'ORA-02292: integrity constraint failed',
    details: { kind: 'constraint', driverCode: 'ORA-02292', retryable: false, details: { constraint: 'FK_ITEMS_ORDERS', table: 'ITEMS', column: 'ORDER_ID', position: 42 }, traceId: 'tr_abc' },
    traceId: 'tr_abc',
  }
  const facts = errorFactsOf(uiError)
  assert.deepEqual(facts, {
    code: 'database/driver', message: 'ORA-02292: integrity constraint failed', kind: 'constraint', driverCode: 'ORA-02292',
    details: { constraint: 'FK_ITEMS_ORDERS', table: 'ITEMS', column: 'ORDER_ID', position: 42 }, traceId: 'tr_abc',
  })
  assert.deepEqual(errorFactLines(facts!), ['约束：FK_ITEMS_ORDERS', '位置：ITEMS.ORDER_ID', '语句第 42 个字符附近'])
  assert.equal(errorCodesText(facts!), ' (ORA-02292)')
})

test('malformed or absent facts are dropped rather than guessed', () => {
  assert.equal(errorFactsOf(undefined), undefined)
  assert.equal(errorFactsOf(null), undefined)
  assert.deepEqual(errorFactsOf({ code: 'client/gated', message: 'wait' }), { code: 'client/gated', message: 'wait' })
  assert.deepEqual(errorFactsOf({ code: 'x', message: 'm', kind: 'not-a-kind', details: 'text' }), { code: 'x', message: 'm' }, 'an unknown kind is not a classification')
  assert.equal(errorFactsOf({ code: 'x', message: 'm', details: { position: 0, constraint: '', hint: 7 } })!.details, undefined)
  assert.equal(errorFactsOf({ code: 'x', message: 'm', details: { position: 3.9 } })!.details?.position, 3)
  assert.deepEqual(errorFactLines(errorFactsOf({ code: 'x', message: 'm' })!), [])
  assert.equal(errorHint(errorFactsOf({ code: 'x', message: 'm' })!), undefined)
  assert.equal(errorCodesText(errorFactsOf({ code: 'x', message: 'm' })!), '')
  assert.equal(errorHeadline(errorFactsOf({ code: 'x', message: 'm' })!), '[x] m')
})

test('kind labels and classes cover every driver kind', () => {
  const labels: Record<string, string> = { auth: '认证失败', permission: '权限不足', syntax: '语法错误', constraint: '约束冲突', data: '数据错误', cancelled: '已取消', timeout: '超时', disconnect: '连接断开', transient: '临时故障', unsupported: '不支持', protocol: '协议错误', 'not-found': '对象不存在' }
  for (const [kind, label] of Object.entries(labels)) assert.equal(errorKindLabel(kind), label, kind)
  assert.equal(errorKindLabel('mystery'), 'mystery')
  assert.equal(errorKindLabel('unknown'), 'unknown', 'the SDK bucket has no label of its own: the raw name is shown')
  assert.equal(errorKindClass('data'), 'data')
  assert.equal(errorKindClass('disconnect'), 'session')
  assert.equal(errorKindClass('unknown'), 'muted')
  assert.equal(errorKindClass(undefined), 'muted')
})

test('failureUi keeps the structure instead of flattening it into the message', () => {
  const failure = { code: 'database/driver' as const, message: 'Duplicate entry', kind: 'constraint' as const, driverCode: '1062', sqlState: '23000', details: { constraint: 'PRIMARY', table: 't' } }
  assert.deepEqual(failureUi(failure), failure)
  assert.deepEqual(failureUi({ code: 'database/timeout' as const, message: 'canceling statement due to statement timeout', kind: 'timeout' as const }), { code: 'database/timeout', message: 'canceling statement due to statement timeout', kind: 'timeout' })
  assert.equal(failureUi(undefined), undefined)
})
