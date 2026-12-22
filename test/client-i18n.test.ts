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
