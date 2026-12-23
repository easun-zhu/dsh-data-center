import test from 'node:test'
import assert from 'node:assert/strict'
import { objectInfoSchema } from '@dsh-data-center/driver-sdk/wire'

test('object metadata: comment and rowsEstimate are optional wire fields and stay typed', () => {
  assert.deepEqual(objectInfoSchema.parse({ name: 'orders', kind: 'table' }), { name: 'orders', kind: 'table' })
  assert.deepEqual(
    objectInfoSchema.parse({ name: 'orders', kind: 'table', schema: 'app', comment: 'orders table', rowsEstimate: 1200.5 }),
    { name: 'orders', kind: 'table', schema: 'app', comment: 'orders table', rowsEstimate: 1200.5 },
  )
  assert.equal(objectInfoSchema.safeParse({ name: 'orders', kind: 'table', rowsEstimate: -1 }).success, false)
  assert.equal(objectInfoSchema.safeParse({ name: 'orders', kind: 'table', comment: 12 }).success, false)
})
