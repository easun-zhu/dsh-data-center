import test from 'node:test'
import assert from 'node:assert/strict'
import { workspaceDocumentSchema } from '../packages/data-center/src/shared/schemas.ts'

test('workspace documents persist connection-detail tabs alongside SQL tabs and still accept old documents', () => {
  const old = workspaceDocumentSchema.parse({ schemaVersion: 1, tabs: [], activeTabId: null })
  assert.equal(old.detailTabs, undefined)
  const next = workspaceDocumentSchema.parse({
    schemaVersion: 1, tabs: [], activeTabId: null,
    detailTabs: [{ id: 'detail_1', connectionId: 'conn_1', title: '演示库' }], activeDetailId: 'detail_1',
  })
  assert.equal(next.detailTabs?.length, 1)
  assert.equal(next.activeDetailId, 'detail_1')
  assert.equal(workspaceDocumentSchema.safeParse({ ...next, detailTabs: [{ id: '', connectionId: 'c', title: 'x' }] }).success, false)
})
