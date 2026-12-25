import test from 'node:test'
import assert from 'node:assert/strict'
import type { RuntimeLimitsPatch, RuntimeLimitsView } from '../packages/data-center/src/shared/types.ts'
import { DomainError } from '../packages/data-center/src/host/errors.ts'
import { DEFAULT_RUNTIME_CONFIG, isDefaultRuntimeConfig, patchRuntimeLimits, runtimeConfigRow, runtimeLimitsRecord, type RuntimeConfig } from '../packages/data-center/src/host/config.ts'
import { RuntimeConfigService, type ConfigEditorPort } from '../packages/data-center/src/host/application/runtime-config.ts'

function flatten(runtime: Record<string, Record<string, number>>): Record<string, number> {
  return Object.fromEntries(Object.entries(runtime).flatMap(([group, fields]) => Object.entries(fields).map(([field, value]) => [`${group}.${field}`, value])))
}

/**
 * A stand-in for DSH's config editor: the row's raw config lives in a map, the change callback is
 * applied exactly as the real editor does (current + inherited), and a missing `runtime` key means
 * the schema defaults — which is what the Loader resolves for a row without an override.
 */
function fakeProfile(options: { current?: Record<string, unknown>; failWith?: Error; mounted?: boolean } = {}) {
  const row = { ...(options.current ?? {}) }
  let effective: RuntimeConfig = 'runtime' in row ? patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, flatten(row.runtime as Record<string, Record<string, number>>)) : DEFAULT_RUNTIME_CONFIG
  const entry = { id: 'database' }
  const edits: unknown[] = []
  const editor: ConfigEditorPort = {
    edit: async (target, change) => {
      if (options.failWith !== undefined) throw options.failWith
      edits.push(target)
      const next = change({ ...row }, {})
      for (const key of Object.keys(row)) delete row[key]
      Object.assign(row, next)
      effective = 'runtime' in next ? patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, flatten(next.runtime as Record<string, Record<string, number>>)) : DEFAULT_RUNTIME_CONFIG
    },
  }
  const service = new RuntimeConfigService(() => effective, {
    entry: () => entry,
    editor: () => (options.mounted === false ? undefined : editor),
  })
  return { service, row, entry, edits, editor, effective: () => effective }
}

test('patchRuntimeLimits applies a flat limit key to its nested field and returns the same object when nothing changes', () => {
  const next = patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.statementTimeoutMs': 900_000 })
  assert.equal(next.query.statementTimeoutMs, 900_000)
  assert.equal(next.query.runTimeoutMs, DEFAULT_RUNTIME_CONFIG.query.runTimeoutMs, 'other limits keep their values')
  assert.equal(DEFAULT_RUNTIME_CONFIG.query.statementTimeoutMs, 60_000, 'the frozen default object is never mutated')
  assert.ok(Object.isFrozen(next))
  assert.equal(patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.statementTimeoutMs': 60_000 }), DEFAULT_RUNTIME_CONFIG, 'a no-op patch returns the same instance')
})

test('patchRuntimeLimits refuses unknown keys, non-integers and values outside the declared range', () => {
  assert.throws(() => patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.noSuchLimit': 1 }), /Unknown runtime limit "query.noSuchLimit"/)
  assert.throws(() => patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.statementTimeoutMs': 1.5 }), /must be an integer, got 1.5/)
  assert.throws(() => patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.statementTimeoutMs': 3_600_001 }), /must be between 100 and 3600000, got 3600001/)
  assert.throws(() => patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.statementTimeoutMs': 99 }), /must be between 100 and 3600000, got 99/)
})

test('runtimeConfigRow writes the complete runtime and drops the override when every limit is at its default', () => {
  const raised = patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.statementTimeoutMs': 900_000 })
  const row = runtimeConfigRow({ other: 'kept' }, raised)
  assert.equal(row.other, 'kept', 'unrelated row keys survive')
  assert.deepEqual(Object.keys(row.runtime as object).sort(), Object.keys(DEFAULT_RUNTIME_CONFIG).sort(), 'every config group is written explicitly')
  assert.equal((row.runtime as Record<string, Record<string, number>>).query.statementTimeoutMs, 900_000)
  assert.ok(!Object.isFrozen((row.runtime as Record<string, Record<string, number>>).query), 'the persisted value is a plain object, not the shared frozen config')
  assert.equal(isDefaultRuntimeConfig(raised), false)
  const reset = runtimeConfigRow({ runtime: { stale: true } }, DEFAULT_RUNTIME_CONFIG)
  assert.equal('runtime' in reset, false, 'an all-default runtime removes the override so the editor drops the row config')
  assert.deepEqual(runtimeLimitsRecord(DEFAULT_RUNTIME_CONFIG).query, { ...DEFAULT_RUNTIME_CONFIG.query })
})

test('RuntimeConfigService.update persists the next limits through the editor against this row and answers with the limits now in effect', async () => {
  const profile = fakeProfile()
  const before = profile.service.view()
  assert.equal(before.limits['query.statementTimeoutMs'], 60_000)
  const after = await profile.service.update({ 'query.statementTimeoutMs': 900_000, 'query.runTimeoutMs': 1_800_000 })
  assert.deepEqual(profile.edits, [profile.entry], 'the editor is given the Loader entry of this plugin row')
  assert.equal(after.limits['query.statementTimeoutMs'], 900_000)
  assert.equal(after.limits['query.runTimeoutMs'], 1_800_000)
  assert.equal(profile.service.view().limits['query.statementTimeoutMs'], 900_000, 'the view is read back from the effective config after the write')
  assert.equal((profile.row.runtime as Record<string, Record<string, number>>).query.statementTimeoutMs, 900_000)
  assert.equal(after.ranges['query.statementTimeoutMs'].max, 3_600_000, 'the view still carries the declared ranges')
})

test('RuntimeConfigService.update writes the complete runtime on top of an existing row config and removes the override on reset', async () => {
  const profile = fakeProfile({ current: { runtime: runtimeLimitsRecord(patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.maxActiveRuns': 16 })), note: 'keep' } })
  await profile.service.update({ 'query.statementTimeoutMs': 300_000 } satisfies RuntimeLimitsPatch)
  assert.equal(profile.row.note, 'keep')
  assert.equal((profile.row.runtime as Record<string, Record<string, number>>).query.maxActiveRuns, 16, 'a limit the patch did not name keeps its effective value')
  assert.equal((profile.row.runtime as Record<string, Record<string, number>>).query.statementTimeoutMs, 300_000)

  const defaults = Object.fromEntries(Object.entries(profile.service.view().ranges).map(([key, range]) => [key, range.defaultValue]))
  const reset = await profile.service.update(defaults)
  assert.equal('runtime' in profile.row, false, 'every limit at its default drops the runtime override')
  assert.equal(reset.limits['query.maxActiveRuns'], 8)
  assert.equal(profile.effective().query.statementTimeoutMs, 60_000)
})

test('RuntimeConfigService.update refuses an invalid patch before touching the profile and reports a missing or failing editor', async () => {
  const profile = fakeProfile()
  await assert.rejects(
    () => profile.service.update({ 'query.statementTimeoutMs': 7_200_000 }),
    (error: unknown) => error instanceof DomainError && error.code === 'database/bad-request' && error.details.key === 'query.statementTimeoutMs',
  )
  await assert.rejects(() => profile.service.update({ bogus: 1 }), (error: unknown) => error instanceof DomainError && error.code === 'database/bad-request')
  assert.deepEqual(profile.edits, [], 'an invalid patch never reaches the editor')

  const unmounted = fakeProfile({ mounted: false })
  await assert.rejects(() => unmounted.service.update({ 'query.statementTimeoutMs': 1_000 }), (error: unknown) => error instanceof DomainError && error.code === 'database/config-rejected')

  const overridden = fakeProfile({ failWith: new Error('Configuration for "database" is overridden by a home patch or command-line overlay') })
  await assert.rejects(
    () => overridden.service.update({ 'query.statementTimeoutMs': 1_000 }),
    (error: unknown) => error instanceof DomainError && error.code === 'database/config-rejected' && /overridden by a home patch/.test(error.message),
  )
  assert.equal(overridden.service.view().limits['query.statementTimeoutMs'], 60_000, 'a refused write leaves the effective limits unchanged')
  const view: RuntimeLimitsView = overridden.service.view()
  assert.equal(view.source, 'config')
})

test('the export settings are validated by kind and length, travel through the same patch, and show under settings (not limits)', async () => {
  const profile = fakeProfile()
  const before = profile.service.view()
  assert.deepEqual(before.settings, { values: { 'exports.csvFormulaGuard': true, 'exports.csvNullText': '' }, source: 'config' }, 'the deployment defaults: guard on, empty NULL text')
  assert.equal(before.limits['exports.csvFormulaGuard'], undefined, 'a switch is not a numeric limit and never reaches the numeric table')
  assert.equal(before.ranges['exports.csvFormulaGuard'], undefined)
  const after = await profile.service.update({ 'exports.csvFormulaGuard': false, 'exports.csvNullText': 'NULL', 'query.statementTimeoutMs': 90_000 })
  assert.deepEqual(after.settings.values, { 'exports.csvFormulaGuard': false, 'exports.csvNullText': 'NULL' })
  assert.equal(after.limits['query.statementTimeoutMs'], 90_000, 'numeric limits and settings share one patch')
  const exports = (profile.row.runtime as Record<string, Record<string, unknown>>).exports
  assert.deepEqual(exports, { csvFormulaGuard: false, csvNullText: 'NULL' }, 'the profile stores the plain nested values')
  assert.equal(isDefaultRuntimeConfig(profile.effective()), false)

  await assert.rejects(() => profile.service.update({ 'exports.csvFormulaGuard': 'no' as never }), /Runtime setting "exports.csvFormulaGuard" must be a boolean, got "no"/)
  await assert.rejects(() => profile.service.update({ 'exports.csvNullText': 1 as never }), /Runtime setting "exports.csvNullText" must be a string, got 1/)
  await assert.rejects(() => profile.service.update({ 'exports.csvNullText': 'x'.repeat(33) }), /must be at most 32 characters, got 33/)
  assert.throws(() => patchRuntimeLimits(DEFAULT_RUNTIME_CONFIG, { 'query.statementTimeoutMs': true as never }), /must be an integer, got true/)
  assert.equal(profile.service.view().settings.values['exports.csvNullText'], 'NULL', 'a refused patch leaves the effective settings unchanged')

  const reset = await profile.service.update({ 'exports.csvFormulaGuard': true, 'exports.csvNullText': '', 'query.statementTimeoutMs': 60_000 })
  assert.equal('runtime' in profile.row, false, 'every limit and setting at its default drops the runtime override')
  assert.deepEqual(reset.settings.values, { 'exports.csvFormulaGuard': true, 'exports.csvNullText': '' })
})
