import test from 'node:test'
import assert from 'node:assert/strict'
import { currentUiLocale, dictionaries, ensureEnglishDictionary, getUiLocaleRevision, registerLocale, setUiLocale, subscribeUiLocale, t as tr, translate } from '../packages/data-center/src/client/i18n.ts'
import { EN_TEXT_A } from '../packages/data-center/src/client/i18n-text-a.ts'
import { EN_TEXT_B } from '../packages/data-center/src/client/i18n-text-b.ts'

// The English source-key dictionary is a DSH package-local chunk in the browser build; tests
// supply the same require.async contract in-process.
const globals = globalThis as unknown as {
  __dshDataCenterRequire?: ((id: string) => unknown) & { async(specifier: string): Promise<unknown> }
}
globals.__dshDataCenterRequire = Object.assign((id: string): never => {
  throw new Error(`unexpected synchronous module request: ${id}`)
}, {
  async: async (specifier: string): Promise<unknown> => {
    if (specifier === './client.i18n-en.js') return { EN_TEXT_A, EN_TEXT_B }
    throw new Error(`unexpected chunk request: ${specifier}`)
  },
})
try { await ensureEnglishDictionary() } finally { delete globals.__dshDataCenterRequire }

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

test('i18n: the zh dictionary carries every source key, so the DSH zh→en fallback stays Chinese', () => {
  assert.equal(dictionaries.zh['执行当前'], '执行当前')
  assert.equal(dictionaries.en['执行当前'], 'Run current')
  assert.equal(translate('执行当前', 'zh'), '执行当前')
  assert.equal(translate('执行当前', 'en'), 'Run current')
  for (const key of Object.keys(dictionaries.en)) assert.ok(key in dictionaries.zh, `zh dictionary is missing ${key}`)
  assert.equal(translate('已取回 {rows} 行', 'zh', { rows: 3 }), '已取回 3 行')
})

test('i18n: an active Chinese locale resolves the Chinese source through a real zh→en fallback chain, and setLocale switches it', () => {
  const dicts = new Map<string, Record<string, string>>()
  let active = 'zh'
  let revision = 0
  const listeners = new Set<() => void>()
  const service = {
    register(ns: string, locale: string, dictionary: Record<string, string>) {
      dicts.set(`${ns}/${locale}`, dictionary)
      return () => undefined
    },
    bind() {
      return (key: string, params?: Readonly<Record<string, unknown>>) => {
        for (const locale of active === 'zh' ? ['zh', 'en'] : ['en']) {
          const value = dicts.get(`dsh-data-center/${locale}`)?.[key]
          if (value !== undefined) return params === undefined ? value : value.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
        }
        return key
      }
    },
    getSnapshot() { return { active, revision } },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    setLocale(id: string) { active = id; revision += 1; for (const listener of [...listeners]) listener() },
  }
  const bound = registerLocale(service)
  try {
    assert.equal(bound('执行当前'), '执行当前', 'zh is the active DSH locale: the en fallback must not win')
    assert.equal(tr('执行当前'), '执行当前')
    assert.equal(currentUiLocale(), 'zh')
    assert.equal(getUiLocaleRevision(), 0)
    let notifications = 0
    const unsubscribe = subscribeUiLocale(() => { notifications += 1 })
    setUiLocale('en')
    assert.equal(currentUiLocale(), 'en')
    assert.equal(bound('执行当前'), 'Run current')
    assert.equal(tr('执行当前'), 'Run current')
    assert.equal(getUiLocaleRevision(), 1)
    assert.equal(notifications, 1)
    setUiLocale('zh')
    assert.equal(bound('执行当前'), '执行当前')
    unsubscribe()
  } finally {
    bound.dispose()
  }
  assert.equal(currentUiLocale(), 'en', 'no locale service → the fallback reports the en view')
})
