/**
 * Client chunk runtime: chunks use DSH's package-local module loader (`require.async` and
 * `__ModuleLoader__.load`), so revisions, caching, concurrency and HMR remain owned by DSH.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { runInThisContext } from 'node:vm'
import { loadChunk } from '../packages/data-center/src/client/chunk-loader.ts'

const globals = globalThis as unknown as Record<string, unknown>

test('loadChunk delegates package-local chunk loading to the scoped DSH require.async', async () => {
  const requests: string[] = []
  const previous = globals.__dshDataCenterRequire
  const scoped = Object.assign((id: string) => ({ id }), {
    async: async (specifier: string) => {
      requests.push(specifier)
      return { loadedFrom: specifier }
    },
  })
  globals.__dshDataCenterRequire = scoped
  try {
    assert.deepEqual(await loadChunk('editor'), { loadedFrom: './client.editor.js' })
    assert.deepEqual(requests, ['./client.editor.js'])
  } finally {
    if (previous === undefined) delete globals.__dshDataCenterRequire
    else globals.__dshDataCenterRequire = previous
  }
  assert.throws(() => loadChunk('editor'), /did not provide require\.async/)
})

test('built client entry and package-local chunks register through DSH ModuleLoader', () => {
  const names = ['workbench', 'editor', 'i18n-en', 'exporters'] as const
  const shell = 'packages/data-center/lib/client.js'
  assert.ok(existsSync(shell), 'npm run build must run before the chunk build test')
  const registrations: { id: string; chunk?: string; factory: unknown }[] = []
  const previousLoader = globals.__ModuleLoader__
  const previousWindow = globals.window
  globals.window = globals
  globals.__ModuleLoader__ = { load: (registration: { id: string; chunk?: string; factory: unknown }) => registrations.push(registration) }
  try {
    runInThisContext(readFileSync(shell, 'utf8'))
    const entry = registrations.find((registration) => registration.id === 'dsh-data-center' && registration.chunk === undefined)
    assert.equal(typeof entry?.factory, 'function', 'the shell registers the dsh-data-center entry factory')
    assert.match(readFileSync(shell, 'utf8'), /globalThis\.__dshDataCenterRequire = require;/)

    for (const name of names) {
      const chunk = `client.${name}.js`
      const file = `packages/data-center/lib/${chunk}`
      assert.ok(existsSync(file), `missing built chunk ${file}`)
      registrations.length = 0
      runInThisContext(readFileSync(file, 'utf8'))
      assert.equal(registrations.length, 1)
      assert.equal(registrations[0]?.id, 'dsh-data-center')
      assert.equal(registrations[0]?.chunk, chunk)
      assert.equal(typeof registrations[0]?.factory, 'function')
    }
  } finally {
    if (previousLoader === undefined) delete globals.__ModuleLoader__
    else globals.__ModuleLoader__ = previousLoader
    if (previousWindow === undefined) delete globals.window
    else globals.window = previousWindow
  }
})
