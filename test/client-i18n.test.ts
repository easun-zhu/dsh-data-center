import test from 'node:test'
import assert from 'node:assert/strict'
import { dictionaries, registerLocale, translate } from '../packages/data-center/src/client/i18n.ts'

test('i18n: locale JSON is flattened to dotted keys and both languages carry the same ui keys', () => {
  assert.ok(dictionaries.zh['meta.title'])
  assert.equal(dictionaries.zh['ui.slot.settings'], '数据库工作台')
  assert.equal(dictionaries.en['ui.slot.settings'], 'Database workbench')
  for (const key of Object.keys(dictionaries.zh)) assert.ok(key in dictionaries.en, `en dictionary is missing ${key}`)
  assert.equal(translate('ui.slot.sidebar', 'en'), 'Database')
  assert.equal(translate('missing.key'), 'missing.key')
})

test('i18n: registerLocale registers both dictionaries and binds the service translator', () => {
  const registered: [string, string, Record<string, string>][] = []
  let bound = ''
  const service = {
    register(ns: string, locale: string, dictionary: Record<string, string>) { registered.push([ns, locale, dictionary]); return () => undefined },
    bind(ns: string) { bound = ns; return (key: string) => key === 'ui.slot.sidebar' ? 'Database (from service)' : '' },
  }
  const t = registerLocale(service)
  assert.deepEqual(registered.map(([ns, locale]) => `${ns}/${locale}`), ['dsh-data-center/zh', 'dsh-data-center/en'])
  assert.equal(bound, 'dsh-data-center')
  assert.equal(t('ui.slot.sidebar'), 'Database (from service)')
  assert.equal(t('ui.slot.settings'), '数据库工作台', 'an empty service translation falls back to the bundled dictionary')
  const fallback = registerLocale(undefined)
  assert.equal(fallback('ui.slot.settings'), '数据库工作台')
})

test('i18n: the translator owns an idempotent disposer; duplicate registration keeps the existing dictionary', () => {
  const dicts = new Map<string, Record<string, string>>()
  let duplicateErrors = 0
  const service = {
    register(ns: string, locale: string, dictionary: Record<string, string>) {
      const key = `${ns}/${locale}`
      if (dicts.has(key)) { duplicateErrors += 1; throw new Error(`locale namespace "${ns}" already has locale "${locale}"`) }
      dicts.set(key, dictionary)
      return () => { if (dicts.get(key) === dictionary) dicts.delete(key) }
    },
    bind() { return (key: string) => key },
  }
  const originalWarn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  try {
    const first = registerLocale(service)
    assert.equal(dicts.size, 2, 'both bundled dictionaries were registered')
    first.dispose()
    assert.equal(dicts.size, 0, 'dispose removes both registrations')
    first.dispose()
    assert.equal(dicts.size, 0, 'dispose is idempotent')

    // Simulate a previous plugin instance whose registration outlived its scope.
    dicts.set('dsh-data-center/zh', dictionaries.zh)
    dicts.set('dsh-data-center/en', dictionaries.en)
    const second = registerLocale(service)
    assert.equal(second('ui.slot.sidebar'), '数据库', 'the existing dictionary still translates')
    assert.equal(duplicateErrors, 2, 'both duplicate attempts were rejected by the service')
    assert.equal(warnings.length, 2)
    second.dispose()
    assert.equal(dicts.size, 2, 'a handle that registered nothing must not remove the existing owner dictionaries')
  } finally {
    console.warn = originalWarn
  }
})

test('i18n: missing service translations and empty values fall back to zh, and params interpolate', () => {
  const calls: Array<{ readonly key: string; readonly params: unknown }> = []
  const service = {
    register() { return () => undefined },
    bind() {
      return (key: string, params?: Readonly<Record<string, unknown>>) => {
        calls.push({ key, params })
        if (key === 'ui.slot.sidebar') return params?.name === 'dev' ? 'Database dev' : 'Database (from service)'
        return key
      }
    },
  }
  const t = registerLocale(service)
  assert.equal(t('ui.slot.sidebar', { name: 'dev' }), 'Database dev')
  assert.deepEqual(calls[0], { key: 'ui.slot.sidebar', params: { name: 'dev' } }, 'params are passed through to DSH bind')
  assert.equal(t('ui.menu.copy', { format: 'TSV' }), '复制为 TSV', 'the service returned the key itself -> bundled zh fallback interpolates')
  assert.equal(t('missing.key'), 'missing.key')
  assert.equal(t('ui.menu.copy', { format: 'CSV' }), '复制为 CSV', 'fallback text interpolates params even when the service has no entry')

  const empty = registerLocale({ register() { return () => undefined }, bind() { return () => '' } })
  assert.equal(empty('ui.slot.sidebar'), '数据库', 'an empty service translation also falls back to zh')
  assert.equal(translate('ui.menu.copy', 'en', { format: 'CSV' }), 'Copy as CSV')
  assert.equal(translate('ui.menu.copy', 'en'), 'Copy as {format}')
  assert.equal(translate('ui.slot.settings', 'zh', { unused: 1 }), '数据库工作台')
  const noLocale = registerLocale(undefined)
  assert.equal(noLocale('ui.menu.copy', { format: 'JSON' }), '复制为 JSON')
  noLocale.dispose()
})
