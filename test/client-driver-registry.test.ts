import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectAndLoadExternalDriver } from '../packages/data-center/src/client/workbench/driver-registry.ts'
import type { DriverCatalogView } from '../packages/data-center/src/shared/types.ts'

test('the client registry inspects first and loads the canonical path with its one-time ticket', async () => {
  const calls: string[] = []
  const view: DriverCatalogView = { apiVersion: 3, packs: [] }
  const result = await inspectAndLoadExternalDriver({
    inspectExternalDriver: async (request) => {
      calls.push(`inspect:${request.path}`)
      return {
        ticket: 'ticket-1', path: '/canonical/pack', driverId: 'custom', version: '1.0.0', label: 'Custom',
        contentDigest: 'a'.repeat(64), expiresAt: 1_000,
      }
    },
    loadExternalDriver: async (request) => {
      calls.push(`load:${request.path}:${request.ticket}`)
      return view
    },
  }, '/typed/pack')
  assert.equal(result, view)
  assert.deepEqual(calls, ['inspect:/typed/pack', 'load:/canonical/pack:ticket-1'])
})

test('a failed inspection never reaches load', async () => {
  const calls: string[] = []
  await assert.rejects(() => inspectAndLoadExternalDriver({
    inspectExternalDriver: async () => { calls.push('inspect'); throw new Error('bad static manifest') },
    loadExternalDriver: async () => { calls.push('load'); return { apiVersion: 3, packs: [] } },
  }, '/pack'), /bad static manifest/)
  assert.deepEqual(calls, ['inspect'])
})
